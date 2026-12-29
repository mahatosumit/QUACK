import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createSweSystem,
  createQuackSystem,
} from "./distributions/swe-system.js";
import { SessionManager } from "./core/session.js";
import { GovernedModelGateway } from "./core/model-gateway.js";
import { ExecutionContext } from "./core/execution-context.js";
import { ExecutionLifecycle } from "./core/lifecycle.js";
import { runQuackDoctor } from "./cli.js";

test("CLI Smoke Test: Bootstrap via createSweSystem and verify Core Runtime Normalization", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "quack-cli-smoke-"));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const dataDir = join(root, "state");

  // 1. Bootstrap system via createSweSystem()
  const system = createSweSystem({
    workspaceRoot: root,
    dataDir,
  });

  assert.ok(system, "System should be instantiated");
  assert.equal(createSweSystem, createQuackSystem, "createSweSystem should alias createQuackSystem");

  // 2. Verify SessionManager and ModelGateway initialization on QuackSystem
  assert.ok(system.sessionManager instanceof SessionManager, "system.sessionManager must be an instance of SessionManager");
  assert.ok(system.modelGateway instanceof GovernedModelGateway, "system.modelGateway must be an instance of GovernedModelGateway");

  // 3. Execute basic session & execution context flow
  const session = system.sessionManager.createSession({
    mode: "agent",
    workspaceRoot: root,
    metadata: { initiator: "cli-smoke" },
  });

  assert.ok(session.identity.sessionId.startsWith("ses_"));
  assert.equal(session.runtimeState.status, "idle");

  session.addMessage("user", "Run smoke test validation");
  session.updateStatus("active");

  const execContext = new ExecutionContext({
    sessionId: session.identity.sessionId,
    workspaceRoot: root,
    eventBus: system.events,
    capabilityBroker: system.capabilityBroker,
    modelGateway: system.modelGateway,
    actor: "cli-runner",
  });

  const lifecycle = new ExecutionLifecycle({
    executionId: execContext.executionId,
    sessionId: execContext.sessionId,
    actor: execContext.actor,
    eventBus: system.events,
  });

  assert.equal(lifecycle.currentPhase, "CREATE");
  assert.equal(lifecycle.transition("INITIALIZE", "Initializing CLI run").ok, true);
  assert.equal(lifecycle.transition("RUN", "Executing command").ok, true);

  // Execute basic system command / diagnostic
  const doctorPassed = await runQuackDoctor(system);
  assert.equal(doctorPassed, true, "Quack doctor check should pass cleanly");

  assert.equal(lifecycle.transition("OBSERVE", "Observing results").ok, true);
  assert.equal(lifecycle.transition("COMPLETE", "CLI command complete").ok, true);

  // 4. Clean shutdown & drainage
  await system.events.drain();
});
