// test/harness/registry.test.ts
// Registry behaviour: adapter lookup, probes, exclusive workspace claims,
// and fail-closed read-only enforcement. Uses in-process fake adapters only.

import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  HarnessRegistry,
  WorkspaceClaimError,
  HarnessNotAvailableError,
} from "../../src/harness/registry.js";
import { OpenCodeHarnessAdapter } from "../../src/harness/opencode.js";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessRequest,
  HarnessResult,
} from "../../src/harness/types.js";

function caps(overrides: Partial<HarnessCapabilities> = {}): HarnessCapabilities {
  return {
    streaming: false,
    toolUse: false,
    fileEdits: false,
    shell: false,
    structuredOutput: false,
    sessionResume: false,
    worktreeIsolation: false,
    localExecution: false,
    readOnlyMode: true,
    ...overrides,
  };
}

class FakeAdapter implements HarnessAdapter {
  readonly id: string;
  readonly capabilities: HarnessCapabilities;
  calls = 0;
  constructor(id: string, capabilities: HarnessCapabilities, private readonly delayMs = 0) {
    this.id = id;
    this.capabilities = capabilities;
  }
  async probe() {
    return { harnessId: this.id, available: true, version: "1.0.0", detail: "fake", latencyMs: 1 };
  }
  async execute(req: HarnessRequest): Promise<HarnessResult> {
    this.calls++;
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    return {
      harnessId: this.id,
      status: "succeeded",
      exitCode: 0,
      output: `done:${req.prompt}`,
      sessionId: null,
      artifacts: [],
      usage: {},
      errors: [],
      toolCalls: 0,
      durationMs: this.delayMs,
      command: [this.id, "<prompt>"],
    };
  }
}

function request(workspace: string, overrides: Partial<HarnessRequest> = {}): HarnessRequest {
  return {
    prompt: "do the thing",
    workspace,
    timeoutMs: 10_000,
    maxOutputBytes: 1024 * 1024,
    readOnly: true,
    metadata: {},
    ...overrides,
  };
}

test("registry: unknown harness fails with a typed error", async () => {
  const registry = new HarnessRegistry();
  await assert.rejects(() => registry.execute("nope", request(tmpdir())), HarnessNotAvailableError);
});

test("registry: list is sorted and probeAll covers every adapter", async () => {
  const registry = new HarnessRegistry();
  registry.register(new FakeAdapter("zeta", caps()));
  registry.register(new FakeAdapter("alpha", caps()));
  assert.deepEqual(registry.list().map((s) => s.id), ["alpha", "zeta"]);
  const probes = await registry.probeAll();
  assert.deepEqual(probes.map((p) => p.harnessId), ["alpha", "zeta"]);
  assert.ok(probes.every((p) => p.available));
});

test("registry: two concurrent executions cannot claim the same workspace", async () => {
  const registry = new HarnessRegistry();
  registry.register(new FakeAdapter("slow", caps(), 100));
  const ws = join(tmpdir(), "forge-claim-ws");

  const first = registry.execute("slow", request(ws));
  await assert.rejects(() => registry.execute("slow", request(ws)), WorkspaceClaimError);
  await first;
  // claim is released after completion
  const after = await registry.execute("slow", request(ws));
  assert.equal(after.status, "succeeded");
  assert.equal(registry.activeClaims(), 0);
});

test("registry: different workspaces run concurrently", async () => {
  const registry = new HarnessRegistry();
  registry.register(new FakeAdapter("slow", caps(), 50));
  const wsA = join(tmpdir(), "forge-claim-a");
  const wsB = join(tmpdir(), "forge-claim-b");
  const [a, b] = await Promise.all([
    registry.execute("slow", request(wsA)),
    registry.execute("slow", request(wsB)),
  ]);
  assert.equal(a.status, "succeeded");
  assert.equal(b.status, "succeeded");
});

test("registry: read-only is refused when the adapter cannot enforce it", async () => {
  const registry = new HarnessRegistry();
  const adapter = new FakeAdapter("writer", caps({ readOnlyMode: false }));
  registry.register(adapter);
  const result = await registry.execute("writer", request(tmpdir(), { readOnly: true }));
  assert.equal(result.status, "failed");
  assert.match(result.errors[0] ?? "", /read-only/);
  assert.equal(adapter.calls, 0, "adapter must never run an unenforceable read-only request");
});

test("registry: write-capable execution is refused until governed mission integration exists", async () => {
  const registry = new HarnessRegistry();
  const adapter = new FakeAdapter("writer", caps({ readOnlyMode: true, fileEdits: true }));
  registry.register(adapter);
  const result = await registry.execute("writer", request(tmpdir(), { readOnly: false }));
  assert.equal(result.status, "failed");
  assert.match(result.errors[0] ?? "", /write-capable execution is refused|read-only/i);
  assert.equal(adapter.calls, 0, "a write-capable harness must never be executed");
  assert.equal(registry.activeClaims(), 0);

  // Omitting readOnly (schema default false) must also fail closed.
  const omitted = { ...request(tmpdir()) } as Partial<HarnessRequest>;
  delete omitted.readOnly;
  const result2 = await registry.execute("writer", omitted as HarnessRequest);
  assert.equal(result2.status, "failed");
  assert.equal(adapter.calls, 0);
});

test("registry: request schema is validated at the boundary", async () => {
  const registry = new HarnessRegistry();
  registry.register(new FakeAdapter("ok", caps()));
  await assert.rejects(
    () => registry.execute("ok", { ...request(tmpdir()), prompt: "" }),
    /prompt|too_small|at least 1/i,
  );
});

test("AC-18: real OpenCodeHarnessAdapter fails closed in HarnessRegistry for both read-only and write requests", async () => {
  const registry = new HarnessRegistry();
  const adapter = new OpenCodeHarnessAdapter({ opencodeBin: join(tmpdir(), "nonexistent-opencode-bin") });
  registry.register(adapter);
  assert.equal(adapter.capabilities.readOnlyMode, false);

  const readOnlyRes = await registry.execute("opencode", request(tmpdir(), { readOnly: true }));
  assert.equal(readOnlyRes.status, "failed");
  assert.match(readOnlyRes.errors[0] ?? "", /cannot mechanically enforce a read-only request/);

  const writeRes = await registry.execute("opencode", request(tmpdir(), { readOnly: false }));
  assert.equal(writeRes.status, "failed");
  assert.match(writeRes.errors[0] ?? "", /write-capable execution is refused/);
  assert.equal(registry.activeClaims(), 0);
});
