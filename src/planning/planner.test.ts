/**
 * QUACK Phase 3 - Planner Tests
 *
 * Verifies objectives decompose into explicit, inspectable multi-step plans
 * and that plans are revisable (re-planner).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Planner } from "./planner.js";
import { RePlanner } from "./re-planner.js";
test("planner produces a plan with explicit steps and status", () => {
  const p = new Planner();
  const plan = p.createPlan("Fix the failing authentication system");
  assert.equal(plan.objective, "Fix the failing authentication system");
  assert.ok(plan.steps.length >= 2);
  assert.equal(plan.status, "NOT_STARTED");
  assert.equal(plan.currentStepIndex, 0);
  for (const step of plan.steps) {
    assert.ok(step.title);
    assert.ok(step.description);
    assert.equal(step.status, "PENDING");
  }
  assert.ok(plan.planId);
});

test("planner respects explicit step list from context", () => {
  const p = new Planner();
  const plan = p.createPlan("custom", {
    steps: [
      { title: "A", description: "step a" },
      { title: "B", description: "step b" },
    ],
  });
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].title, "A");
  assert.equal(plan.steps[1].title, "B");
});

test("planner caps steps at maxSteps", () => {
  const p = new Planner({ maxSteps: 2 });
  const plan = p.createPlan("x", {
    steps: [
      { title: "1", description: "a" },
      { title: "2", description: "b" },
      { title: "3", description: "c" },
    ],
  });
  assert.equal(plan.steps.length, 2);
});

test("fix/bug objectives get a root-cause step", () => {
  const p = new Planner();
  const plan = p.createPlan("Fix the failing authentication tests");
  const titles = plan.steps.map((s) => s.title.toLowerCase());
  assert.ok(titles.some((t) => t.includes("root cause") || t.includes("fix")));
});

test("replanner revises a failed step and records the reason", () => {
  const p = new Planner();
  const plan = p.createPlan("objective", {
    steps: [
      { title: "Inspect", description: "inspect code" },
      { title: "Fix", description: "apply fix" },
      { title: "Verify", description: "run tests" },
    ],
  });
  const rp = new RePlanner();
  const revised = rp.replan(plan, {
    reason: "unexpected condition invalidated assumption",
    failedStepId: plan.steps[1].id,
    newSteps: [{ title: "Re-diagnose", description: "investigate new evidence" }],
  });
  assert.equal(revised.version, plan.version + 1);
  assert.equal(revised.metadata?.lastReplanReason, "unexpected condition invalidated assumption");
  assert.ok(revised.steps.some((s) => s.title.includes("[Recovery]")));
  const failed = revised.steps.find((s) => s.id === plan.steps[1].id);
  assert.equal(failed!.status, "FAILED");
  assert.equal(failed!.error, "unexpected condition invalidated assumption");
});
