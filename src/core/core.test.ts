import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createId,
  now,
  ok,
  fail,
  isQuackResult,
} from "./types.js";
import {
  QuackRuntimeError,
  ValidationError,
  ConfigurationError,
  ProviderError,
  ModelError,
  ToolError,
  PermissionError,
  CapabilityDeniedError,
  ExecutionError,
  VerificationError,
  PersistenceError,
  CancellationError,
  TimeoutError,
  RecoveryError,
  isQuackError,
} from "./errors.js";
import {
  CoreSession,
  SessionManager,
  type SessionIdentity,
  type SessionConfig,
} from "./session.js";
import { ExecutionContext } from "./execution-context.js";
import { ExecutionLifecycle } from "./lifecycle.js";
import { GovernedModelGateway } from "./model-gateway.js";
import { EventBus } from "../events/event-bus.js";
import {
  PermissionBackedCapabilityBroker,
  InMemoryCapabilityGrantRegistry,
} from "../security/capability-broker.js";
import { DenyByDefaultPermissionPolicy } from "../security/permissions.js";
import type { GovernedModelRuntime } from "../models/governed-runtime.js";
import type { ModelRequest } from "../models/runtime.js";

describe("Core Runtime Normalization", () => {
  describe("Types & Helpers", () => {
    it("createId generates unique prefixed ids", () => {
      const id1 = createId("exec");
      const id2 = createId("exec");
      assert.ok(id1.startsWith("exec_"));
      assert.ok(id2.startsWith("exec_"));
      assert.notEqual(id1, id2);
    });

    it("now returns valid ISO 8601 UTC timestamp", () => {
      const ts = now();
      assert.match(ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.ok(Number.isFinite(Date.parse(ts)));
    });

    it("ok and fail construct valid QuackResult types", () => {
      const success = ok({ answer: 42 });
      assert.equal(success.ok, true);
      assert.equal(success.data.answer, 42);

      const failure = fail({
        code: "err.test",
        message: "Test failure",
        category: "runtime",
        recoverable: true,
      });
      assert.equal(failure.ok, false);
      assert.equal(failure.error.code, "err.test");
      assert.equal(failure.error.message, "Test failure");
      assert.equal(failure.error.category, "runtime");
      assert.equal(failure.error.recoverable, true);
    });

    it("isQuackResult detects results correctly", () => {
      assert.equal(isQuackResult(ok("yes")), true);
      assert.equal(isQuackResult(fail({ code: "err", message: "no", category: "runtime", recoverable: false })), true);
      assert.equal(isQuackResult(null), false);
      assert.equal(isQuackResult({ ok: "not-boolean" }), false);
      assert.equal(isQuackResult({ ok: true }), true);
    });
  });

  describe("Error Hierarchy", () => {
    it("isQuackError identifies quack error objects and classes", () => {
      const err = new ValidationError("Invalid parameter", "val.invalid", { field: "name" });
      assert.equal(isQuackError(err), true);
      assert.equal(isQuackError(err.toQuackError()), true);
      assert.equal(isQuackError(new Error("plain error")), false);
      assert.equal(isQuackError(null), false);
    });

    it("QuackRuntimeError serializes properly with toQuackError", () => {
      const err = new ExecutionError("Execution died", "exec.died", false, { step: 3 });
      const serialized = err.toQuackError();
      assert.equal(serialized.code, "exec.died");
      assert.equal(serialized.message, "Execution died");
      assert.equal(serialized.category, "execution");
      assert.equal(serialized.recoverable, false);
      assert.deepEqual(serialized.context, { step: 3 });
    });

    it("instantiates distinct error subclasses with appropriate categories", () => {
      const valErr = new ValidationError("val");
      assert.equal(valErr.category, "validation");

      const cfgErr = new ConfigurationError("cfg");
      assert.equal(cfgErr.category, "configuration");

      const provErr = new ProviderError("prov");
      assert.equal(provErr.category, "provider");

      const mdlErr = new ModelError("mdl");
      assert.equal(mdlErr.category, "model");

      const toolErr = new ToolError("tool");
      assert.equal(toolErr.category, "tool");

      const permErr = new PermissionError("perm");
      assert.equal(permErr.category, "permission");

      const capErr = new CapabilityDeniedError("cap");
      assert.equal(capErr.category, "permission");

      const verErr = new VerificationError("ver");
      assert.equal(verErr.category, "verification");

      const perErr = new PersistenceError("per");
      assert.equal(perErr.category, "persistence");

      const canErr = new CancellationError("can");
      assert.equal(canErr.category, "cancellation");

      const toErr = new TimeoutError("to");
      assert.equal(toErr.category, "timeout");

      const recErr = new RecoveryError("rec");
      assert.equal(recErr.category, "recovery");
    });
  });

  describe("Session & SessionManager", () => {
    it("manages session identity, config, and messages", () => {
      const eventBus = new EventBus();
      const manager = new SessionManager(eventBus);

      const session = manager.createSession({
        mode: "agent",
        workspaceRoot: "/workspace",
        metadata: { env: "test" },
      });

      assert.ok(session.identity.sessionId.startsWith("ses_"));
      assert.equal(session.config.mode, "agent");
      assert.equal(session.config.workspaceRoot, "/workspace");
      assert.equal(session.runtimeState.status, "idle");

      const msg1 = session.addMessage("user", "Hello world");
      assert.equal(msg1.role, "user");
      assert.equal(msg1.content, "Hello world");
      assert.equal(session.context.history.length, 1);

      session.addMessage("assistant", "Response text");
      assert.equal(session.context.history.length, 2);
    });

    it("supports snapshots and state restoration", () => {
      const identity: SessionIdentity = {
        sessionId: "ses_snap_test",
        createdAt: now(),
        updatedAt: now(),
        metadata: {},
      };
      const config: SessionConfig = {
        mode: "chat",
        workspaceRoot: "/root",
      };
      const session = new CoreSession(identity, config);

      session.addMessage("user", "Initial turn");
      session.updateStatus("active");
      session.setActiveMission("mis_001");

      const snapshot = session.createSnapshot();
      assert.equal(snapshot.state.status, "active");
      assert.equal(snapshot.state.activeMissionId, "mis_001");
      assert.equal(snapshot.conversation.history.length, 1);

      // Mutate further
      session.addMessage("assistant", "Turn 2");
      session.updateStatus("paused");
      session.setActiveMission("mis_002");
      assert.equal(session.context.history.length, 2);
      assert.equal(session.runtimeState.status, "paused");

      // Restore snapshot
      session.restoreSnapshot(snapshot);
      assert.equal(session.runtimeState.status, "active");
      assert.equal(session.runtimeState.activeMissionId, "mis_001");
      assert.equal(session.context.history.length, 1);
      assert.equal(session.context.history[0].content, "Initial turn");
    });

    it("SessionManager enforces lifecycle constraints", () => {
      const manager = new SessionManager();
      const session = manager.createSession({ sessionId: "ses_static" });

      assert.throws(() => {
        manager.createSession({ sessionId: "ses_static" });
      }, /Session already exists/);

      assert.equal(manager.listSessions().length, 1);
      assert.equal(manager.getSession("ses_static")?.identity.sessionId, "ses_static");

      session.updateStatus("active");
      assert.throws(() => {
        manager.deleteSession("ses_static");
      }, /Cannot delete active session/);

      session.updateStatus("completed");
      const deleted = manager.deleteSession("ses_static");
      assert.equal(deleted, true);
      assert.equal(manager.listSessions().length, 0);
    });
  });

  describe("ExecutionContext", () => {
    it("initializes context and provides abort capability", () => {
      const eventBus = new EventBus();
      const ctx = new ExecutionContext({
        sessionId: "ses_1",
        workspaceRoot: "/root",
        eventBus,
        metadata: { role: "admin" },
      });

      assert.equal(ctx.sessionId, "ses_1");
      assert.equal(ctx.workspaceRoot, "/root");
      assert.equal(ctx.signal.aborted, false);
      assert.equal(ctx.metadata.role, "admin");

      ctx.abort("User cancelled");
      assert.equal(ctx.signal.aborted, true);
    });

    it("creates child contexts that inherit parent properties and propagate aborts", () => {
      const eventBus = new EventBus();
      const parent = new ExecutionContext({
        sessionId: "ses_parent",
        workspaceRoot: "/root",
        eventBus,
        metadata: { parentProp: "alpha" },
      });

      const child = parent.createChildContext({
        taskId: "tsk_child",
        metadata: { childProp: "beta" },
      });

      assert.equal(child.sessionId, "ses_parent");
      assert.equal(child.taskId, "tsk_child");
      assert.equal(child.workspaceRoot, "/root");
      assert.equal(child.metadata.parentProp, "alpha");
      assert.equal(child.metadata.childProp, "beta");
      assert.notEqual(child.executionId, parent.executionId);
      assert.equal(child.signal.aborted, false);

      parent.abort("Parent terminated");
      assert.equal(parent.signal.aborted, true);
      assert.equal(child.signal.aborted, true);
    });
  });

  describe("ExecutionLifecycle", () => {
    it("follows the canonical 5-phase transition model and emits events", () => {
      const eventBus = new EventBus();
      const eventsEmitted: string[] = [];
      eventBus.on("harness.execution.completed", (event) => {
        eventsEmitted.push(`${(event.payload as any).fromPhase}->${(event.payload as any).toPhase}`);
      });

      const lifecycle = new ExecutionLifecycle({
        eventBus,
        sessionId: "ses_lc",
      });

      assert.equal(lifecycle.currentPhase, "CREATE");
      assert.equal(lifecycle.isTerminal, false);

      const r1 = lifecycle.transition("INITIALIZE", "Setting up dependencies");
      assert.equal(r1.ok, true);
      assert.equal(lifecycle.currentPhase, "INITIALIZE");

      const r2 = lifecycle.transition("RUN", "Starting execution");
      assert.equal(r2.ok, true);
      assert.equal(lifecycle.currentPhase, "RUN");

      const r3 = lifecycle.transition("OBSERVE", "Analyzing output");
      assert.equal(r3.ok, true);
      assert.equal(lifecycle.currentPhase, "OBSERVE");

      const r4 = lifecycle.transition("COMPLETE", "Done");
      assert.equal(r4.ok, true);
      assert.equal(lifecycle.currentPhase, "COMPLETE");
      assert.equal(lifecycle.isTerminal, true);

      assert.deepEqual(eventsEmitted, [
        "CREATE->INITIALIZE",
        "INITIALIZE->RUN",
        "RUN->OBSERVE",
        "OBSERVE->COMPLETE",
      ]);

      const state = lifecycle.state;
      assert.equal(state.transitions.length, 4);
      assert.ok(state.completedAt !== undefined);
    });

    it("rejects invalid phase transitions", () => {
      const lifecycle = new ExecutionLifecycle();
      // Cannot transition CREATE -> COMPLETE directly
      const result = lifecycle.transition("COMPLETE");
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "execution.invalid_transition");
      assert.equal(lifecycle.currentPhase, "CREATE");
    });

    it("rejects transitions once in terminal phase", () => {
      const lifecycle = new ExecutionLifecycle();
      lifecycle.transition("CANCELLED", "Aborted before run");
      assert.equal(lifecycle.isTerminal, true);

      const result = lifecycle.transition("RUN");
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "execution.terminal_phase");
    });
  });

  describe("GovernedModelGateway", () => {
    it("redacts wire secrets and emits routing events", async () => {
      const secretToken = "sk-abcdef1234567890abcdef123456";
      const eventBus = new EventBus();
      let routedEvent: any = null;
      eventBus.on("model.routed", (event) => {
        routedEvent = event;
      });

      const mockRuntime: GovernedModelRuntime = {
        generate: async (req: ModelRequest) => {
          // Assert that the runtime receives the redacted prompt
          assert.ok(!req.prompt.includes(secretToken));
          assert.ok(req.prompt.includes("[REDACTED]"));
          return ok({
            id: "resp_001",
            providerId: "anthropic",
            model: req.model ?? "claude-3-5-sonnet",
            text: `Generated response with token ${secretToken}`,
            usage: { inputTokens: 10, outputTokens: 20 },
            finishReason: "stop",
            latencyMs: 150,
          });
        },
        stream: async function* () {
          yield { id: "1", providerId: "test", model: "m", text: "chunk", done: true };
        },
      } as any;

      const gateway = new GovernedModelGateway(mockRuntime, undefined, eventBus);

      const res = await gateway.generate(
        { prompt: `My key is ${secretToken}` },
        { actor: "test-runner", sessionId: "ses_gw" },
      );

      assert.equal(res.ok, true);
      assert.ok(!res.data.text.includes(secretToken));
      assert.ok(res.data.text.includes("[REDACTED]"));
      assert.ok(routedEvent !== null);
      assert.equal(routedEvent.payload.providerId, "anthropic");
      assert.equal(routedEvent.payload.inputTokens, 10);
    });

    it("respects capability broker enforcement", async () => {
      const policy = new DenyByDefaultPermissionPolicy();
      const registry = new InMemoryCapabilityGrantRegistry();
      const broker = new PermissionBackedCapabilityBroker(policy, registry);
      const mockRuntime: GovernedModelRuntime = {
        generate: async () => ok({ id: "1", providerId: "p", model: "m", text: "ok", usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop", latencyMs: 10 }),
        stream: async function* () {},
      } as any;

      const gateway = new GovernedModelGateway(mockRuntime, broker);

      // Without grant, generate should fail with permission error
      const res = await gateway.generate(
        { prompt: "Test query" },
        { actor: "agent-1", missionId: "mis-locked" },
      );

      assert.equal(res.ok, false);
      assert.equal(res.error.category, "permission");
      assert.equal(res.error.code, "model.permission_denied");
    });
  });
});
