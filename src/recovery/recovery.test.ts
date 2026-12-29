/**
 * QUACK Phase 3 - Recovery Classifier & Policy Tests
 *
 * Verifies deterministic failure classification and policy-driven recovery
 * actions: permission denials, timeouts, validation errors, model errors,
 * transient failures, and terminal escalation after repeated attempts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { FailureClassifier } from "./classifier.js";
import { RecoveryPolicyManager } from "./policies.js";
import { NormalizedToolResult } from "../agent/types.js";

function tr(status: NormalizedToolResult["status"], error?: string): NormalizedToolResult {
  return { intentId: "i", toolName: "tool", status, error, executionTimeMs: 1 };
}

test("classifier: permission denial is PERMISSION and non-retryable", () => {
  const c = new FailureClassifier();
  const a = c.classify(tr("DENIED", "Capability permission denied by policy"));
  assert.equal(a.category, "PERMISSION");
  assert.equal(a.retryable, false);
  assert.equal(a.recommendedStrategy, "REPLAN_STEP");
});

test("classifier: approval-required escalates to human approval", () => {
  const c = new FailureClassifier();
  const a = c.classify(tr("APPROVAL_REQUIRED", "requires human approval"));
  assert.equal(a.category, "PERMISSION");
  assert.equal(a.recommendedStrategy, "REQUEST_HUMAN_APPROVAL");
});

test("classifier: timeout is RESOURCE and retryable with backoff", () => {
  const c = new FailureClassifier();
  const a = c.classify(tr("TIMEOUT", "timed out after 5s"));
  assert.equal(a.category, "RESOURCE");
  assert.equal(a.retryable, true);
  assert.equal(a.recommendedStrategy, "RETRY_WITH_BACKOFF");
  assert.ok(a.backoffMs !== undefined);
});

test("classifier: invalid argument is VALIDATION and retryable by adaptation", () => {
  const c = new FailureClassifier();
  const a = c.classify(tr("FAILURE", "invalid argument: missing parameter"));
  assert.equal(a.category, "VALIDATION");
  assert.equal(a.recommendedStrategy, "ADAPT_ARGUMENTS");
});

test("classifier: context length exceeded is MODEL with PRUNE_CONTEXT", () => {
  const c = new FailureClassifier();
  const a = c.classify(tr("FAILURE", "context length exceeded"));
  assert.equal(a.category, "MODEL");
  assert.equal(a.recommendedStrategy, "PRUNE_CONTEXT");
});

test("classifier: unknown error is PERMANENT and non-retryable", () => {
  const c = new FailureClassifier();
  const a = c.classify(tr("FAILURE", "mysterious internal failure"));
  assert.equal(a.category, "PERMANENT");
  assert.equal(a.retryable, false);
});

test("policy: PERMISSION escalates to approval", () => {
  const p = new RecoveryPolicyManager();
  const a = p.determineAction("PERMISSION", 0);
  assert.equal(a.escalateToApproval, true);
  assert.equal(a.terminate, false);
  assert.equal(a.strategy, "REQUEST_HUMAN_APPROVAL");
});

test("policy: TRANSIENT retries with exponential backoff, then escalates to terminal", () => {
  const p = new RecoveryPolicyManager({ maxRetries: 2 });
  const first = p.determineAction("TRANSIENT", 0);
  assert.equal(first.strategy, "RETRY_WITH_BACKOFF");
  assert.equal(first.terminate, false);
  assert.ok(first.delayMs !== undefined);

  // attempt 2 == maxRetries -> FAIL_TERMINAL
  const terminal = p.determineAction("TRANSIENT", 2);
  assert.equal(terminal.strategy, "FAIL_TERMINAL");
  assert.equal(terminal.terminate, true);
});

test("policy: PERMANENT triggers replan", () => {
  const p = new RecoveryPolicyManager();
  const a = p.determineAction("PERMANENT", 0);
  assert.equal(a.strategy, "REPLAN_STEP");
  assert.equal(a.shouldReplan, true);
});

test("policy: VALIDATION adapts arguments without escalating", () => {
  const p = new RecoveryPolicyManager();
  const a = p.determineAction("VALIDATION", 0);
  assert.equal(a.strategy, "ADAPT_ARGUMENTS");
  assert.equal(a.escalateToApproval, false);
  assert.equal(a.terminate, false);
});
