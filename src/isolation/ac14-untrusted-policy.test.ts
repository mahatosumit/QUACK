import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../events/event-bus.js";
import { AllowListPermissionPolicy } from "../security/permissions.js";
import { InMemoryCapabilityGrantRegistry, PermissionBackedCapabilityBroker } from "../security/capability-broker.js";
import { ToolRegistry, EchoTool } from "../tools/tool.js";
import { ActionProviderRegistry, ActionRuntime } from "../actions/runtime.js";
import { InMemoryActionExecutionLedger } from "../actions/ledger.js";
import { DefaultExecutionHarness } from "../runtime/mission-lifecycle/harness.js";
import { createProposal } from "../runtime/mission-lifecycle/action-contract.js";
import { WorkloadAdapterRegistry } from "./workload-adapter.js";
import { IsolationBackendRegistry } from "./backend-resolver.js";
import { ContainerIsolationBackend } from "./container-backend.js";
import { WorkerProcessIsolationBackend } from "./worker-backend.js";
import { IsolationSupervisor } from "./supervisor.js";

test("D5 / AC-14: untrusted workloads fail closed when weak level requested or container daemon unavailable", async () => {
  const ws = mkdtempSync(join(tmpdir(), "quack-d5-untrusted-"));
  const srcDir = join(ws, "mod");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "entry.mjs"), "export default async () => ({ ok: true });", "utf8");

  const worker = new WorkerProcessIsolationBackend();
  const container = new ContainerIsolationBackend({ availabilityCacheMs: 0 });
  const registry = new IsolationBackendRegistry();
  registry.register({
    id: worker.id,
    supportedLevels: worker.supportedLevels,
    guarantees: worker.guarantees,
    availability: async () => ({ available: true, reason: "worker ready" }),
    execute: (req) => worker.execute(req),
  });
  registry.register({
    id: "docker-unavailable-sim",
    supportedLevels: container.supportedLevels,
    guarantees: container.guarantees,
    availability: async () => ({ available: false, reason: "docker daemon unavailable in test" }),
    execute: async () => { throw new Error("must not execute"); },
  });

  const supervisor = new IsolationSupervisor({
    registry,
    events: new EventBus(),
    workspaceRoot: ws,
  });

  try {
    // 1. Attempting WORKER_PROCESS for an untrusted workload must deny before resolution (never downgrade)
    const weakRes = await supervisor.execute({
      missionId: "mis-d5-1",
      stepIndex: 0,
      capability: "untrusted_plugin",
      executionId: "exec-d5-1",
      requiredLevel: "WORKER_PROCESS",
      workloadTrust: "untrusted",
      profile: {
        filesystem: { workspaceRoot: ws },
        network: { mode: "DENY" },
        environment: { variables: {}, secrets: [] },
        limits: { wallClockMs: 5000 },
      },
      workload: { kind: "module", entry: "entry.mjs", args: {} },
      sourceDirectory: srcDir,
    });
    assert.equal(weakRes.status, "DENIED");
    assert.equal(weakRes.backendId, "none");
    assert.match(weakRes.error ?? "", /CONTAINER_ISOLATED/);

    // 2. Requesting CONTAINER_ISOLATED when container backend is unavailable must deny, never fall back to worker backend
    const contRes = await supervisor.execute({
      missionId: "mis-d5-2",
      stepIndex: 0,
      capability: "untrusted_plugin",
      executionId: "exec-d5-2",
      requiredLevel: "CONTAINER_ISOLATED",
      workloadTrust: "untrusted",
      profile: {
        filesystem: { workspaceRoot: ws },
        network: { mode: "DENY" },
        environment: { variables: {}, secrets: [] },
        limits: { wallClockMs: 5000 },
      },
      workload: { kind: "module", entry: "entry.mjs", args: {} },
      sourceDirectory: srcDir,
    });
    assert.equal(contRes.status, "DENIED");
    assert.equal(contRes.backendId, "none");
    assert.equal(contRes.evidence.cleanup, "CLEANED");
    assert.match(contRes.error ?? "", /cannot be satisfied/i);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("D5 / AC-14: DefaultExecutionHarness propagates adapter workloadTrust and denies weak isolation fail-closed", async () => {
  const ws = mkdtempSync(join(tmpdir(), "quack-d5-harness-"));
  const srcDir = join(ws, "mod");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "entry.cjs"), "exports.run = async () => ({ executed: true });", "utf8");

  try {
    const events = new EventBus();
    const grants = new InMemoryCapabilityGrantRegistry();
    const broker = new PermissionBackedCapabilityBroker(new AllowListPermissionPolicy(["workspace.read"]), grants);
    const tools = new ToolRegistry();
    tools.register(new EchoTool());
    const actionProviders = new ActionProviderRegistry();
    const actionRuntime = new ActionRuntime(actionProviders, {
      ledger: new InMemoryActionExecutionLedger(),
      validateExecutionContext: () => ({ allowed: true, reason: "t" }),
      decidePermission: async () => ({ allowed: true, reason: "t" }),
    });
    grants.ensureGrant({
      missionId: "mis-d5-harness",
      capabilities: ["permission.workspace.read"],
      approval: { approvedBy: "t", reason: "t", approvedAt: new Date().toISOString() },
    });
    const descriptor = {
      contractVersion: "1.0.0", id: "fixture.untrusted", providerId: "fixture", name: "Untrusted", description: "d",
      inputSchema: { type: "object" }, riskClass: "READ_ONLY", sideEffect: "read", externalCommunication: false,
      financialImpact: false, authenticationScopes: [], requiredPermissions: ["workspace.read"], idempotent: true,
      supportsDryRun: false, supportsCompensation: false, timeoutMs: 10_000, dataClassification: "public",
      networkRequirements: [], approval: "NEVER",
    };
    actionProviders.register({
      metadata: () => ({ contractVersion: "1.0.0", providerId: "fixture", displayName: "F", transport: "local", boundary: "local" }),
      health: async () => ({ status: "HEALTHY", checkedAt: new Date().toISOString() }),
      discoverActions: async () => [descriptor],
      execute: async () => { throw new Error("must not bypass isolation"); },
    } as never);

    const worker = new WorkerProcessIsolationBackend();
    const registry = new IsolationBackendRegistry();
    registry.register({
      id: worker.id,
      supportedLevels: worker.supportedLevels,
      guarantees: worker.guarantees,
      availability: async () => ({ available: true, reason: "worker ready" }),
      execute: (req) => worker.execute(req),
    });
    const supervisor = new IsolationSupervisor({ registry, events, workspaceRoot: ws });
    const adapters = new WorkloadAdapterRegistry();
    adapters.register({
      capability: "fixture.untrusted",
      entry: "entry.cjs",
      requiredLevel: "WORKER_PROCESS",
      workloadTrust: "untrusted",
      sourceDirectory: srcDir,
      description: "untrusted adapter misconfigured with weak isolation",
      validateArguments: () => ({ ok: true }),
      verification: { kind: "none", reason: "test" },
    });

    const harness = new DefaultExecutionHarness(actionRuntime, broker, actionProviders, tools, events, {
      defaultTimeoutMs: 5000,
      requireVerificationForIrreversible: true,
      isolation: { supervisor, adapters },
    });
    const res = await harness.execute(
      createProposal({
        missionId: "mis-d5-harness",
        capability: "fixture.untrusted",
        arguments: {},
        intent: "test",
        riskLevel: "READ_ONLY",
        sandbox: "IN_PROCESS_TRUSTED",
        idempotencyKey: "k-d5-harness",
        timeoutMs: 5000,
        selectionReason: "test",
        proposedBy: "t",
      }),
      { missionId: "mis-d5-harness", runId: "r", iterationId: "i", actor: "t", stepIndex: 0 },
    );
    assert.equal(res.outcome.actionResult.status, "DENIED");
    assert.match(String(res.outcome.actionResult.output?.reason ?? res.outcome.actionResult.output?.error ?? ""), /CONTAINER_ISOLATED/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
