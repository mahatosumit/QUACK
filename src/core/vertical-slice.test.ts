import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EventBus,
  type QuackEvent,
} from "../events/event-bus.js";
import {
  SessionManager,
  ExecutionContext,
  ExecutionLifecycle,
  GovernedModelGateway,
  ok,
  createId,
} from "./index.js";
import {
  PermissionBackedCapabilityBroker,
  InMemoryCapabilityGrantRegistry,
} from "../security/capability-broker.js";
import { AllowListPermissionPolicy } from "../security/permissions.js";
import type { GovernedModelRuntime } from "../models/governed-runtime.js";
import type { ModelRequest, ModelStreamChunk } from "../models/runtime.js";

describe("Phase 1 Vertical Slice Integration Test", () => {
  it("executes the full end-to-end lifecycle flow", async () => {
    // 1. Initialize Event Infrastructure
    const eventBus = new EventBus();
    const capturedEvents: QuackEvent[] = [];
    eventBus.onAny((event) => {
      capturedEvents.push(event);
    });

    // 2. Initialize Security & Capability Broker
    const policy = new AllowListPermissionPolicy(["provider.invoke"]);
    const grantRegistry = new InMemoryCapabilityGrantRegistry();
    grantRegistry.createGrant({
      missionId: "mis_phase1_e2e",
      capabilities: ["permission.provider.invoke"],
      approval: {
        approvedBy: "security-officer",
        reason: "Phase 1 E2E grant",
        approvedAt: new Date().toISOString(),
      },
    });
    const capabilityBroker = new PermissionBackedCapabilityBroker(policy, grantRegistry);

    // 3. Setup Model Runtime and Governed Model Gateway
    const mockModelRuntime: GovernedModelRuntime = {
      generate: async (req: ModelRequest) => {
        return ok({
          id: createId("resp"),
          providerId: "anthropic",
          model: req.model ?? "claude-3-5-sonnet",
          text: `Processed: ${req.prompt}`,
          usage: { inputTokens: 15, outputTokens: 25 },
          finishReason: "stop",
          latencyMs: 85,
        });
      },
      stream: async function* (req: ModelRequest) {
        const words = req.prompt.split(" ");
        for (let i = 0; i < words.length; i++) {
          yield {
            id: `chunk_${i}`,
            providerId: "anthropic",
            model: req.model ?? "claude-3-5-sonnet",
            text: `${words[i]} `,
            done: i === words.length - 1,
          };
        }
      },
    } as any;

    const modelGateway = new GovernedModelGateway(mockModelRuntime, capabilityBroker, eventBus);

    // 4. Create Session via SessionManager
    const sessionManager = new SessionManager(eventBus);
    const session = sessionManager.createSession({
      mode: "agent",
      workspaceRoot: "D:/workspace/quack-e2e",
      metadata: { initiatedBy: "test-suite", environment: "ci" },
    });

    assert.ok(session.identity.sessionId.startsWith("ses_"));
    assert.equal(session.runtimeState.status, "idle");

    // 5. Ingest User Request
    const userMsg = session.addMessage("user", "Analyze and refactor the auth subsystem");
    assert.equal(userMsg.role, "user");
    assert.equal(userMsg.content, "Analyze and refactor the auth subsystem");
    session.updateStatus("active");
    session.setActiveMission("mis_phase1_e2e");

    // 6. Initialize Execution Context & Child Context
    const rootContext = new ExecutionContext({
      sessionId: session.identity.sessionId,
      missionId: "mis_phase1_e2e",
      workspaceRoot: session.config.workspaceRoot,
      eventBus,
      capabilityBroker,
      modelGateway,
      actor: "agent-planner",
      metadata: { actor: "agent-planner" },
    });

    const taskContext = rootContext.createChildContext({
      taskId: "tsk_stream_prompt",
      metadata: { stepIndex: 1 },
    });

    // 7. Lifecycle Progression: CREATE -> INITIALIZE -> RUN
    const lifecycle = new ExecutionLifecycle({
      executionId: taskContext.executionId,
      sessionId: taskContext.sessionId,
      missionId: taskContext.missionId,
      taskId: taskContext.taskId,
      actor: taskContext.actor,
      eventBus,
    });

    assert.equal(lifecycle.currentPhase, "CREATE");

    const initResult = lifecycle.transition("INITIALIZE", "Setting up dependencies");
    assert.equal(initResult.ok, true);
    assert.equal(lifecycle.currentPhase, "INITIALIZE");

    const runResult = lifecycle.transition("RUN", "Dispatching model query");
    assert.equal(runResult.ok, true);
    assert.equal(lifecycle.currentPhase, "RUN");

    // 8. Model Gateway Invocation (Streaming) with Capability Broker Validation
    const streamedChunks: ModelStreamChunk[] = [];
    for await (const chunk of modelGateway.stream(
      { prompt: "Refactor plan for auth subsystem" },
      {
        sessionId: taskContext.sessionId,
        missionId: taskContext.missionId,
        taskId: taskContext.taskId,
        executionId: taskContext.executionId,
        actor: taskContext.actor ?? "agent-planner",
        signal: taskContext.signal,
      },
    )) {
      streamedChunks.push(chunk);
    }

    assert.ok(streamedChunks.length > 0);
    const assembledStream = streamedChunks.map((c) => c.text).join("");
    assert.equal(assembledStream.trim(), "Refactor plan for auth subsystem");

    // 9. Model Gateway Invocation (Generate)
    const genResult = await modelGateway.generate(
      { prompt: "Final confirmation check" },
      {
        sessionId: taskContext.sessionId,
        missionId: taskContext.missionId,
        taskId: taskContext.taskId,
        executionId: taskContext.executionId,
        actor: taskContext.actor ?? "agent-planner",
        signal: taskContext.signal,
      },
    );

    assert.equal(genResult.ok, true);
    if (genResult.ok) {
      assert.equal(genResult.data.text, "Processed: Final confirmation check");
      session.addMessage("assistant", genResult.data.text);
    }

    // 10. Lifecycle Progression: RUN -> OBSERVE -> COMPLETE
    const observeResult = lifecycle.transition("OBSERVE", "Verifying stream completion");
    assert.equal(observeResult.ok, true);
    assert.equal(lifecycle.currentPhase, "OBSERVE");

    const completeResult = lifecycle.transition("COMPLETE", "Task completed successfully");
    assert.equal(completeResult.ok, true);
    assert.equal(lifecycle.currentPhase, "COMPLETE");
    assert.equal(lifecycle.isTerminal, true);

    // 11. Verify Lifecycle and Model Event Bus Dispatches
    const eventTypes = capturedEvents.map((e) => e.type);
    assert.ok(eventTypes.includes("harness.execution.completed"));
    assert.ok(eventTypes.includes("model.routed"));
    assert.ok(eventTypes.includes("model.stream.chunk"));

    // 12. Session State Snapshotting & Restoration
    const sessionSnapshot = session.createSnapshot();
    assert.equal(sessionSnapshot.conversation.history.length, 2);
    assert.equal(sessionSnapshot.state.status, "active");
    assert.equal(sessionSnapshot.state.activeMissionId, "mis_phase1_e2e");

    session.updateStatus("completed");
    assert.equal(session.runtimeState.status, "completed");

    // Verify snapshot restores original active state
    session.restoreSnapshot(sessionSnapshot);
    assert.equal(session.runtimeState.status, "active");
    assert.equal(session.context.history[1].content, "Processed: Final confirmation check");
  });
});
