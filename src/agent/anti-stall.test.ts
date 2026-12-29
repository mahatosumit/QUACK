/**
 * QUACK Phase 3 - Anti-Stall Guard Tests
 *
 * Verifies detection of repeated identical actions, repeated identical failures,
 * oscillating actions, and no-progress loops.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { AntiStallGuard } from "./anti-stall.js";
import { ToolIntent, NormalizedToolResult } from "./types.js";

function intent(toolName: string, parameters: Record<string, unknown>): ToolIntent {
  return { intentId: `i_${toolName}_${JSON.stringify(parameters)}`, toolName, parameters };
}

function result(status: NormalizedToolResult["status"], error?: string): NormalizedToolResult {
  return {
    intentId: "x",
    toolName: "x",
    status,
    error,
    executionTimeMs: 1,
  };
}

test("no stall on divergent successful actions", () => {
  const g = new AntiStallGuard();
  g.recordAction(intent("read_file", { path: "a" }), result("SUCCESS"), true);
  g.recordAction(intent("read_file", { path: "b" }), result("SUCCESS"), true);
  g.recordAction(intent("read_file", { path: "c" }), result("SUCCESS"), true);
  assert.equal(g.inspect().stalled, false);
});

test("detects repeated identical action", () => {
  const g = new AntiStallGuard();
  const same = intent("read_file", { path: "a" });
  g.recordAction(same, result("SUCCESS"), true);
  g.recordAction(same, result("SUCCESS"), true);
  g.recordAction(same, result("SUCCESS"), true);
  const d = g.inspect();
  assert.equal(d.stalled, true);
  assert.equal(d.stallType, "REPEATED_IDENTICAL_ACTION");
});

test("detects repeated identical failure", () => {
  const g = new AntiStallGuard({ maxIdenticalFailures: 2 });
  const fail = intent("execute_command", { command: "bad" });
  g.recordAction(fail, result("FAILURE", "boom"), false);
  g.recordAction(fail, result("FAILURE", "boom"), false);
  const d = g.inspect();
  assert.equal(d.stalled, true);
  assert.equal(d.stallType, "REPEATED_IDENTICAL_FAILURE");
});

test("detects oscillating actions A-B-A-B", () => {
  const g = new AntiStallGuard();
  g.recordAction(intent("a", {}), result("SUCCESS"), true);
  g.recordAction(intent("b", {}), result("SUCCESS"), true);
  g.recordAction(intent("a", {}), result("SUCCESS"), true);
  g.recordAction(intent("b", {}), result("SUCCESS"), true);
  const d = g.inspect();
  assert.equal(d.stalled, true);
  assert.equal(d.stallType, "OSCILLATING_ACTIONS");
});

test("detects no-progress loop", () => {
  const g = new AntiStallGuard({ maxNoProgressIterations: 4 });
  for (let i = 0; i < 4; i++) {
    g.recordNoProgress();
  }
  const d = g.inspect();
  assert.equal(d.stalled, true);
  assert.equal(d.stallType, "NO_PROGRESS_LOOP");
});

test("reset clears history and stall state", () => {
  const g = new AntiStallGuard();
  const same = intent("read_file", { path: "a" });
  g.recordAction(same, result("SUCCESS"), true);
  g.recordAction(same, result("SUCCESS"), true);
  g.recordAction(same, result("SUCCESS"), true);
  assert.equal(g.inspect().stalled, true);
  g.reset();
  assert.equal(g.inspect().stalled, false);
});
