/**
 * QUACK Phase 3 - Agent Verifier Bridge Tests
 *
 * Verifies domain-aware verification: ACTION SUCCESS must not be conflated with
 * OBJECTIVE SUCCESS. Coding/research/general objectives are judged by the right
 * domain verifier with evidence.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentVerifierBridge } from "./agent-verifier-bridge.js";
import { NormalizedToolResult } from "../agent/types.js";

function tr(toolName: string, status: NormalizedToolResult["status"], error?: string): NormalizedToolResult {
  return { intentId: "i", toolName, status, error, executionTimeMs: 1 };
}

test("coding objective with a successful write verifies true", async () => {
  const b = new AgentVerifierBridge();
  const e = await b.evaluate({
    objective: "Fix the bug in auth",
    toolResults: [tr("edit_file", "SUCCESS")],
  });
  assert.equal(e.verified, true);
  assert.equal(e.score, 1.0);
});

test("coding objective with tool failure is not verified (action != objective)", async () => {
  const b = new AgentVerifierBridge();
  const e = await b.evaluate({
    objective: "Fix the bug in auth",
    toolResults: [tr("edit_file", "FAILURE", "boom")],
  });
  assert.equal(e.verified, false);
});

test("research objective with answer and read tools verifies", async () => {
  const b = new AgentVerifierBridge();
  const e = await b.evaluate({
    objective: "Research the JWT spec",
    finalAnswer: "JWT is a compact token format for securely transmitting claims...",
    toolResults: [tr("web_fetch", "SUCCESS")],
  });
  assert.equal(e.verified, true);
});

test("general objective with a final answer but no tools verifies", async () => {
  const b = new AgentVerifierBridge();
  const e = await b.evaluate({
    objective: "Summarize the system state",
    finalAnswer: "The system is healthy",
  });
  assert.equal(e.verified, true);
});

test("general objective with no answer and failed tools is not verified", async () => {
  const b = new AgentVerifierBridge();
  const e = await b.evaluate({
    objective: "Summarize the system state",
    toolResults: [tr("read_file", "FAILURE")],
  });
  assert.equal(e.verified, false);
});

test("explicit domain overrides keyword selection", async () => {
  const b = new AgentVerifierBridge();
  // "code" keyword would select CodingVerifier, but explicit research domain wins.
  const e = await b.evaluate({
    objective: "Summarize the codebase",
    domain: "GeneralObjectiveVerifier",
    finalAnswer: "A synthesis of the codebase",
  });
  assert.equal(e.verified, true);
});
