/**
 * QUACK Phase 3 - Checkpoint & Resume Tests
 *
 * Verifies deterministic checkpoint serialization, integrity, and cold resumption
 * rehydration without secrets.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentCheckpointEngine } from "./checkpoint.js";
import { AgentResumeManager } from "./resume.js";
import { DEFAULT_AGENT_BUDGET } from "./types.js";
import { AgentContextEngine } from "./context-engine.js";

function makeUsage() {
  return {
    iterations: 3,
    toolCalls: 2,
    wallClockMs: 10,
    tokensUsed: 100,
    consecutiveFailures: 0,
    startTime: Date.now() - 10,
  };
}

test("checkpoint stores all execution state and is retrievable", () => {
  const engine = new AgentCheckpointEngine();
  const ctx = new AgentContextEngine();
  ctx.addSystemDirective("directive");

  const cp = engine.createCheckpoint({
    agentId: "agent_1",
    objective: "fix tests",
    state: "EXECUTING",
    currentIteration: 3,
    budget: DEFAULT_AGENT_BUDGET,
    usage: makeUsage(),
    iterationHistory: [],
    contextItems: ctx.getAllItems(),
    lastObservation: { step: 3 },
  });

  assert.equal(cp.agentId, "agent_1");
  assert.equal(cp.state, "EXECUTING");
  assert.ok(cp.checksum);
  assert.equal(engine.getCheckpoint(cp.checkpointId), cp);
  assert.equal(engine.getLatestForAgent("agent_1")!.currentIteration, 3);
});

test("getLatestForAgent returns highest iteration", () => {
  const engine = new AgentCheckpointEngine();
  engine.createCheckpoint({
    agentId: "a", objective: "o", state: "EXECUTING", currentIteration: 1,
    budget: DEFAULT_AGENT_BUDGET, usage: makeUsage(), iterationHistory: [], contextItems: [], lastObservation: {},
  });
  engine.createCheckpoint({
    agentId: "a", objective: "o", state: "EXECUTING", currentIteration: 5,
    budget: DEFAULT_AGENT_BUDGET, usage: makeUsage(), iterationHistory: [], contextItems: [], lastObservation: {},
  });
  assert.equal(engine.getLatestForAgent("a")!.currentIteration, 5);
});

test("resume rehydrates state machine, budget, context and iteration history", () => {
  const engine = new AgentCheckpointEngine();
  const ctx = new AgentContextEngine();
  ctx.addSystemDirective("directive");

  const cp = engine.createCheckpoint({
    agentId: "agent_2",
    objective: "refactor",
    state: "EXECUTING",
    currentIteration: 7,
    budget: { ...DEFAULT_AGENT_BUDGET, maxIterations: 50 },
    usage: makeUsage(),
    iterationHistory: [],
    contextItems: ctx.getAllItems(),
    lastObservation: {},
  });

  const resumed = AgentResumeManager.resumeFromCheckpoint(cp);
  assert.equal(resumed.agentId, "agent_2");
  assert.equal(resumed.objective, "refactor");
  assert.equal(resumed.currentIteration, 7);
  assert.equal(resumed.stateMachine.currentState, "EXECUTING");
  assert.equal(resumed.budgetTracker.usage.iterations, 3);
  assert.equal(resumed.contextEngine.getAllItems().length, 1);
  assert.equal(resumed.budgetTracker.budget.maxIterations, 50);
});

test("checkpoint engine does not introduce secret-bearing fields", () => {
  const engine = new AgentCheckpointEngine();
  const cp = engine.createCheckpoint({
    agentId: "a", objective: "o", state: "EXECUTING", currentIteration: 1,
    budget: DEFAULT_AGENT_BUDGET, usage: makeUsage(), iterationHistory: [], contextItems: [], lastObservation: {},
  });
  const json = JSON.stringify(cp);
  // Engine must not add credential-bearing fields of its own.
  assert.ok(!/"(password|passwd|apiKey|api_key|secret|authorization)"/i.test(json));
});
