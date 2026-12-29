/**
 * QUACK Phase 3 - Resource Budget Tracker Tests
 *
 * Verifies hard caps on iterations, tool calls, wall clock, tokens, and
 * consecutive failures — the anti-runaway guards of the agent runtime.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentBudgetTracker } from "./budget.js";

test("budget default is not exceeded at start", () => {
  const t = new AgentBudgetTracker();
  const check = t.checkBudget();
  assert.equal(check.exceeded, false);
});

test("iteration cap trips MAX_ITERATIONS_EXCEEDED", () => {
  const t = new AgentBudgetTracker({ maxIterations: 3 });
  t.recordIteration();
  t.recordIteration();
  t.recordIteration(); // 3 == max, allowed
  assert.equal(t.checkBudget().exceeded, false);
  t.recordIteration(); // 4 > max
  const check = t.checkBudget();
  assert.equal(check.exceeded, true);
  assert.equal(check.reason, "MAX_ITERATIONS_EXCEEDED");
});

test("tool call cap trips MAX_TOOL_CALLS_EXCEEDED", () => {
  const t = new AgentBudgetTracker({ maxToolCalls: 2 });
  t.recordToolCall();
  t.recordToolCall();
  assert.equal(t.checkBudget().exceeded, false);
  t.recordToolCall();
  assert.equal(t.checkBudget().reason, "MAX_TOOL_CALLS_EXCEEDED");
});

test("token cap trips MAX_TOKENS_EXCEEDED", () => {
  const t = new AgentBudgetTracker({ maxTokens: 100 });
  t.recordTokens(60, 60); // 120 total
  assert.equal(t.checkBudget().reason, "MAX_TOKENS_EXCEEDED");
});

test("consecutive failures trip at threshold", () => {
  const t = new AgentBudgetTracker({ maxConsecutiveFailures: 3 });
  t.recordFailure();
  t.recordFailure();
  t.recordFailure(); // == max (>= threshold)
  assert.equal(t.checkBudget().reason, "MAX_CONSECUTIVE_FAILURES_EXCEEDED");
});

test("recordSuccess resets consecutive failure counter", () => {
  const t = new AgentBudgetTracker({ maxConsecutiveFailures: 3 });
  t.recordFailure();
  t.recordFailure();
  t.recordSuccess();
  t.recordFailure();
  t.recordFailure();
  assert.equal(t.checkBudget().exceeded, false);
});

test("wall clock cap trips MAX_WALL_CLOCK_EXCEEDED", async () => {
  const t = new AgentBudgetTracker({ maxWallClockMs: 50 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(t.checkBudget().reason, "MAX_WALL_CLOCK_EXCEEDED");
});

test("usage and remaining reflect recorded activity", () => {
  const t = new AgentBudgetTracker({ maxIterations: 10, maxToolCalls: 10 });
  t.recordIteration();
  t.recordToolCall();
  assert.equal(t.usage.iterations, 1);
  assert.equal(t.usage.toolCalls, 1);
  const rem = t.getRemaining();
  assert.equal(rem.remainingIterations, 9);
  assert.equal(rem.remainingToolCalls, 9);
});

test("negative token inputs are clamped to zero", () => {
  const t = new AgentBudgetTracker();
  t.recordTokens(-5, -5);
  assert.equal(t.usage.tokensUsed, 0);
});
