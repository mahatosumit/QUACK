// test/harness/adapters.test.ts
// Process and HTTP behaviour of the real adapters against fakes:
// fake Pi CLI scripts (success, failure, timeout) and a fake llama.cpp server.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { PiHarnessAdapter } from "../../src/harness/pi.js";
import { OpenCodeHarnessAdapter } from "../../src/harness/opencode.js";
import { LocalEndpointHarnessAdapter } from "../../src/model-router/local-harness.js";
import type { HarnessRequest } from "../../src/harness/types.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "forge-harness-"));
}

function writeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body, "utf8");
  return path;
}

const OK_SCRIPT = `
const args = process.argv.slice(2);
const prompt = args[args.length - 1];
console.log(JSON.stringify({ type: "session", id: "fake-session-1", cwd: process.cwd() }));
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" }, usage: { input: 2, output: 1 } }));
console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "write", args: { path: "/ws/out.txt" } }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "echo:" + prompt }], usage: { input: 7, output: 3, cost: { total: 0.001 } } } }));
`;

const FAIL_SCRIPT = `
console.log(JSON.stringify({ type: "session", id: "fake-session-2" }));
console.error("provider exploded");
process.exit(3);
`;

const SLEEP_SCRIPT = `
console.log(JSON.stringify({ type: "session", id: "fake-session-3" }));
setTimeout(() => { console.log("too late"); }, 8000);
`;

const AGENT_ERROR_SCRIPT = `
console.log(JSON.stringify({ type: "session", id: "fake-session-4" }));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "400: context overflow" } }));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`;

const EMPTY_SCRIPT = `
console.log(JSON.stringify({ type: "session", id: "fake-session-5" }));
`;

function request(workspace: string, overrides: Partial<HarnessRequest> = {}): HarnessRequest {
  return {
    prompt: "say hello",
    workspace,
    timeoutMs: 10_000,
    maxOutputBytes: 1024 * 1024,
    readOnly: false,
    metadata: {},
    ...overrides,
  };
}

test("pi adapter: probe reports unavailable when the CLI entry is missing", async () => {
  const adapter = new PiHarnessAdapter({ piCliEntry: join(tmpdir(), "does-not-exist", "cli.js"), piNodeBin: process.execPath });
  const probe = await adapter.probe();
  assert.equal(probe.available, false);
  assert.match(probe.detail, /not configured or missing/);
});

test("pi adapter: executes a fake CLI and parses text, session, usage and artifacts", async () => {
  const dir = tempDir();
  try {
    const script = writeScript(dir, "ok.mjs", OK_SCRIPT);
    const adapter = new PiHarnessAdapter({ piCliEntry: script, piNodeBin: process.execPath });
    const probe = await adapter.probe();
    assert.equal(probe.available, true);
    const result = await adapter.execute(request(dir));
    assert.equal(result.status, "succeeded");
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "echo:say hello");
    assert.equal(result.sessionId, "fake-session-1");
    assert.deepEqual(result.usage, { tokensIn: 7, tokensOut: 3, costUsd: 0.001 });
    assert.deepEqual(result.artifacts.map((a) => a.path), ["/ws/out.txt"]);
    // prompt is one argv element, never re-split
    assert.ok(result.command.includes("<prompt>"));
    assert.ok(!result.command.includes("say hello"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi adapter: non-zero exit is a failure carrying stderr evidence", async () => {
  const dir = tempDir();
  try {
    const script = writeScript(dir, "fail.mjs", FAIL_SCRIPT);
    const adapter = new PiHarnessAdapter({ piCliEntry: script, piNodeBin: process.execPath });
    const result = await adapter.execute(request(dir));
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 3);
    assert.ok(result.errors.some((e) => e.includes("provider exploded")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi adapter: timeout kills the process tree and reports timed-out", async () => {
  const dir = tempDir();
  try {
    const script = writeScript(dir, "sleep.mjs", SLEEP_SCRIPT);
    const adapter = new PiHarnessAdapter({ piCliEntry: script, piNodeBin: process.execPath });
    const started = Date.now();
    const result = await adapter.execute(request(dir, { timeoutMs: 1500 }));
    const elapsed = Date.now() - started;
    assert.equal(result.status, "timed-out");
    assert.ok(result.errors.some((e) => e.includes("timed out")));
    assert.ok(elapsed < 7000, `timeout must not wait for the child to finish (took ${elapsed}ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi adapter: exit 0 with an agent error is a failure, never a false success", async () => {
  const dir = tempDir();
  try {
    const script = writeScript(dir, "agent-error.mjs", AGENT_ERROR_SCRIPT);
    const adapter = new PiHarnessAdapter({ piCliEntry: script, piNodeBin: process.execPath });
    const result = await adapter.execute(request(dir));
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, "failed");
    assert.ok(result.errors.some((e) => e.includes("context overflow")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi adapter: exit 0 with no text, artifacts or tool calls is a failure", async () => {
  const dir = tempDir();
  try {
    const script = writeScript(dir, "empty.mjs", EMPTY_SCRIPT);
    const adapter = new PiHarnessAdapter({ piCliEntry: script, piNodeBin: process.execPath });
    const result = await adapter.execute(request(dir));
    assert.equal(result.status, "failed");
    assert.ok(result.errors.some((e) => e.includes("no text, artifacts or tool calls")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode adapter: missing configured binary is reported, not spawned", async () => {
  const adapter = new OpenCodeHarnessAdapter({ opencodeBin: join(tmpdir(), "nope", "opencode.exe") });
  const probe = await adapter.probe();
  assert.equal(probe.available, false);
  assert.match(probe.detail, /cannot resolve|not found/);
});

test("local endpoint adapter: probe and execute against a fake llama.cpp server", async () => {
  const server: Server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "qwen-test" }] }));
      return;
    }
    if (req.url?.endsWith("/chat/completions")) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { model?: string };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: `local-pong:${parsed.model}` } }] }));
      });
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const adapter = new LocalEndpointHarnessAdapter({ localBaseUrl: `http://127.0.0.1:${port}/v1`, localModel: "qwen-test" });
    const probe = await adapter.probe();
    assert.equal(probe.available, true);
    assert.match(probe.detail, /qwen-test/);
    const result = await adapter.execute(request(tmpdir()));
    assert.equal(result.status, "succeeded");
    assert.equal(result.output, "local-pong:qwen-test");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("local endpoint adapter: unreachable endpoint probes unavailable", async () => {
  const adapter = new LocalEndpointHarnessAdapter({ localBaseUrl: "http://127.0.0.1:9/v1", localModel: "x" });
  const probe = await adapter.probe();
  assert.equal(probe.available, false);
  assert.match(probe.detail, /unreachable/);
});
