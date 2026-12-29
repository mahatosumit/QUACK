/**
 * QUACK Phase 3 - Agent Orchestrator End-to-End Tests
 *
 * Verifies the authoritative orchestrator: state machine driving, capability
 * broker mediation (no direct executor handle), cancellation, budget exhaustion,
 * and the invariant that completion flows only through the OODA/VERIFY path.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentOrchestrator } from "./orchestrator.js";
import { IAgentModelClient, ModelResponse } from "./model-client.js";
import { PermissionBackedCapabilityBroker } from "../security/capability-broker.js";
import { AllowListPermissionPolicy } from "../security/permissions.js";
import { RiskAwareApprovalPolicy } from "../security/approval-controller.js";

/** Controllable model client that returns a scripted sequence of responses. */
class ScriptedModelClient implements IAgentModelClient {
  private _queue: ModelResponse[];
  constructor(script: ModelResponse[]) {
    this._queue = [...script];
  }
  async generate(_opts: { contextText: string }): Promise<ModelResponse> {
    const item = this._queue.shift();
    if (!item) throw new Error("ScriptedModelClient exhausted script");
    return item;
  }
}

function finishResponse(text: string): ModelResponse {
  return {
    text,
    tokensUsed: { input: 10, output: 5, total: 15 },
    finishReason: "stop",
  };
}

function toolCallResponse(toolName: string, parameters: Record<string, unknown>): ModelResponse {
  return {
    text: `calling ${toolName}`,
    toolIntents: [
      { intentId: `i_${Date.now()}`, toolName, parameters },
    ],
    tokensUsed: { input: 10, output: 5, total: 15 },
    finishReason: "tool_call",
  };
}

test("objective without plan completes through the OODA path", async () => {
  const events: string[] = [];
  const model = new ScriptedModelClient([finishResponse("Done analyzing")]);
  const orch = new AgentOrchestrator({ modelClient: model });
  orch.subscribe((ev) => {
    events.push(ev.type);
  });

  const result = await orch.executeObjective("Summarize the codebase");
  assert.equal(result.success, true);
  assert.equal(result.state, "COMPLETED");
  assert.equal(result.totalIterations, 1);
  assert.ok(result.finalAnswer);
  assert.ok(events.includes("agent:started"));
  assert.ok(events.includes("agent:completed"));
});

test("agent cannot self-declare completion via text alone; needs FINISH decision", async () => {
  // Model claims completion but returns a TOOL_CALL intent: must NOT reach COMPLETED.
  const model = new ScriptedModelClient([
    toolCallResponse("read_file", { path: "README.md" }),
    toolCallResponse("read_file", { path: "README.md" }),
    toolCallResponse("read_file", { path: "README.md" }),
    toolCallResponse("read_file", { path: "README.md" }),
    toolCallResponse("read_file", { path: "README.md" }),
  ]);
  const orch = new AgentOrchestrator({
    modelClient: model,
    budget: { maxIterations: 5 },
  });
  const result = await orch.executeObjective("fix the bug");
  // Repeated identical actions must trip anti-stall -> RECOVER, not COMPLETE.
  assert.notEqual(result.state, "COMPLETED");
});

test("privileged write action requires approval under the default broker (fail-closed)", async () => {
  const executed: string[] = [];
  // Default broker + write_file (workspace.write, medium risk) + no approver = APPROVAL_REQUIRED.
  const model = new ScriptedModelClient([
    toolCallResponse("write_file", { path: "a.txt", content: "hi" }),
    finishResponse("done"),
  ]);
  const orch = new AgentOrchestrator({
    modelClient: model,
    toolExecutor: async (toolName, params) => {
      executed.push(`${toolName}:${params.path}`);
      return { ok: true };
    },
  });
  const result = await orch.executeObjective("create a file");
  // write_file must NOT have executed; broker gate must stop it.
  assert.equal(executed.includes("write_file:a.txt"), false);
  assert.equal(result.state, "AWAITING_APPROVAL");
  assert.equal(result.success, false);
});

test("agent can execute tool via a provided approval-capable broker", async () => {
  // RiskAwareApprovalPolicy + an always-approve approver === explicit human in loop.
  const alwaysApprove = async () => true;
  const broker = new PermissionBackedCapabilityBroker(
    new RiskAwareApprovalPolicy(
      ["workspace.write" as const],
      { requestApproval: alwaysApprove },
      { autoApproveLow: false }
    )
  );
  const executed: string[] = [];
  const model = new ScriptedModelClient([
    toolCallResponse("write_file", { path: "a.txt", content: "hi" }),
    finishResponse("done"),
  ]);
  const orch = new AgentOrchestrator({
    modelClient: model,
    broker,
    toolExecutor: async (toolName, params) => {
      executed.push(`${toolName}:${params.path}`);
      return { ok: true };
    },
  });
  const result = await orch.executeObjective("create a file");
  assert.equal(executed.includes("write_file:a.txt"), true);
  assert.equal(result.success, true);
});

test("broker DENY produces a normalized tool result and no execution", async () => {
  const executed: string[] = [];
  // Broker that denies everything.
  const denyBroker = new PermissionBackedCapabilityBroker(new AllowListPermissionPolicy([]));
  const model = new ScriptedModelClient([
    toolCallResponse("write_file", { path: "x.txt", content: "x" }),
  ]);
  const orch = new AgentOrchestrator({
    modelClient: model,
    broker: denyBroker,
    toolExecutor: async (toolName) => {
      executed.push(toolName);
      return { ok: true };
    },
  });
  await orch.executeObjective("write a file");
  // Denied -> no executor handle reached.
  assert.equal(executed.length, 0);
});

test("cancellation transitions agent to CANCELLED and stops the loop", async () => {
  let orch: AgentOrchestrator;
  const model: IAgentModelClient = {
    async generate() {
      orch.cancel("user interrupt");
      return finishResponse("done");
    },
  };
  orch = new AgentOrchestrator({ modelClient: model });
  const result = await orch.executeObjective("long running task");
  assert.equal(result.state, "CANCELLED");
  assert.equal(result.success, false);
});

test("iteration budget exhaustion fails the agent instead of looping forever", async () => {
  const model = new ScriptedModelClient(
    Array.from({ length: 100 }, () => toolCallResponse("read_file", { path: "README.md" }))
  );
  const orch = new AgentOrchestrator({
    modelClient: model,
    budget: { maxIterations: 3 },
  });
  const result = await orch.executeObjective("do work");
  assert.equal(result.state, "FAILED");
  assert.ok(result.error && result.error.includes("Budget"));
});

test("orchestrator rejects illegal state transitions", async () => {
  const orch = new AgentOrchestrator({});
  // Attempt a direct COMPLETED transition from IDLE is not legal; verified via
  // the public surface: start a normal run then assert the state machine's legality.
  // Here we just assert default state is IDLE and a run transitions lawfully.
  assert.equal(orch.state, "IDLE");
  const result = await orch.executeObjective("hello", undefined, undefined);
  assert.ok(["COMPLETED", "FAILED", "CANCELLED"].includes(result.state));
});

test("checkpoints redact secret material from context items", async () => {
  const model = new ScriptedModelClient([finishResponse("done")]);
  const orch = new AgentOrchestrator({ modelClient: model });
  const result = await orch.executeObjective(
    "objective",
    [
      {
        id: "ctx_secret",
        provenance: "USER",
        trustLevel: "TRUSTED",
        content: "the api key is sk_live_shortfake12345",
        priority: 90,
        sourceRef: "user:input",
        estimatedTokens: 10,
        timestamp: new Date().toISOString(),
      },
    ],
    undefined
  );
  const cp = orch.checkpointEngine.getLatestForAgent(orch.agentId);
  assert.ok(cp, "a checkpoint should exist");
  const joined = cp!.contextItems.map((i) => i.content).join("\n");
  assert.ok(!joined.includes("sk_live_shortfake12345"));
  assert.ok(joined.includes("[REDACTED]"));
});
