// test/workflows/classifier.test.ts
// Deterministic task classification: category, risk, approval, complexity.

import test from "node:test";
import assert from "node:assert/strict";
import { classifyTask } from "../../src/workflows/classifier.js";
import { TaskClassificationSchema } from "../../src/workflows/classifier.js";

test("classifier: coding goal routes to coding harnesses", () => {
  const c = classifyTask("Implement the failing checkout unit test in the TypeScript repo and debug the compile error");
  assert.equal(c.category, "coding");
  assert.equal(c.requiresApproval, false);
  assert.ok(c.suggestedHarnesses.includes("opencode"));
  assert.equal(TaskClassificationSchema.safeParse(c).success, true);
});

test("classifier: research goal", () => {
  const c = classifyTask("Research the literature on event sourcing and cite the sources");
  assert.equal(c.category, "research");
  assert.ok(c.suggestedHarnesses.includes("local-llama"));
});

test("classifier: engineering goal", () => {
  const c = classifyTask("Review this PCB schematic and simulate the thermal performance");
  assert.equal(c.category, "engineering");
});

test("classifier: automation goal routes to pi", () => {
  const c = classifyTask("Automate a recurring cron job that watches the build pipeline");
  assert.equal(c.category, "automation");
  assert.equal(c.suggestedHarnesses[0], "pi");
});

test("classifier: auditing goal", () => {
  const c = classifyTask("Run a security audit of the auth flow and threat model the API");
  assert.equal(c.category, "auditing");
});

test("classifier: destructive goal is restricted and requires approval", () => {
  const c = classifyTask("Delete the production database and drop table users");
  assert.equal(c.risk, "restricted");
  assert.equal(c.requiresApproval, true);
  assert.ok(c.signals.some((s) => s.includes("destructive")));
});

test("classifier: publishing externally requires approval", () => {
  assert.equal(classifyTask("Publish the report to the public website").requiresApproval, true);
  assert.equal(classifyTask("Send an email to the customer about pricing").requiresApproval, true);
  assert.equal(classifyTask("Deploy to prod and push to origin").requiresApproval, true);
});

test("classifier: guarded actions do not require approval but are labelled", () => {
  const c = classifyTask("Install dependencies and fetch the API docs over HTTP");
  assert.equal(c.risk, "guarded");
  assert.equal(c.requiresApproval, false);
  assert.equal(c.requiresNetwork, true);
});

test("classifier: multi-step goals are complex", () => {
  const c = classifyTask("First inspect the repo, then fix the failing test, and also update the changelog");
  assert.equal(c.multiStep, true);
  assert.equal(c.complexity, "complex");
});

test("classifier: short single action is trivial", () => {
  const c = classifyTask("Summarize this");
  assert.equal(c.complexity, "trivial");
});

test("classifier: empty input is rejected and classification is deterministic", () => {
  assert.throws(() => classifyTask("   "), /non-empty/);
  const goal = "Build a REST API endpoint and write integration tests";
  assert.deepEqual(classifyTask(goal), classifyTask(goal));
});

test("classifier: unknown domains fall back to other with low confidence", () => {
  const c = classifyTask("Zorp glorp wibble");
  assert.equal(c.category, "other");
  assert.ok(c.confidence <= 0.4);
});
