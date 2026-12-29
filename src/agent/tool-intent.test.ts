/**
 * QUACK Phase 3 - Tool Intent & Capability Mapping Tests
 *
 * Verifies untrusted intent validation and that every tool intent maps to a
 * permission-backed CapabilityRequest (no ambient authority).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolIntentManager } from "./tool-intent.js";
import { ToolResultNormalizer } from "./tool-result.js";

test("validateRawIntent rejects non-object and missing toolName", () => {
  const m = new ToolIntentManager();
  assert.equal(m.validateRawIntent(null).valid, false);
  assert.equal(m.validateRawIntent({}).valid, false);
  assert.equal(m.validateRawIntent({ toolName: "" }).valid, false);
});

test("validateRawIntent accepts valid intent and parses parameters", () => {
  const m = new ToolIntentManager();
  const res = m.validateRawIntent({
    toolName: "read_file",
    parameters: { path: "README.md" },
    rationale: "inspect",
  });
  assert.equal(res.valid, true);
  assert.equal(res.intent!.toolName, "read_file");
  assert.deepEqual(res.intent!.parameters, { path: "README.md" });
  assert.equal(res.intent!.rationale, "inspect");
});

test("mapped capability request carries a permission for the broker", () => {
  const m = new ToolIntentManager();
  const req = m.mapToCapabilityRequest(
    { intentId: "i1", toolName: "read_file", parameters: { path: "src/a.ts" } },
    { actor: "agent_x" }
  );
  assert.equal(req.capabilityId, "permission.workspace.read");
  assert.equal(req.permission, "workspace.read");
  assert.equal(req.action, "READ");
  assert.equal(req.resource.kind, "workspace");
  assert.equal(req.resource.path, "src/a.ts");
  assert.equal(req.actor, "agent_x");
});

test("execute_command maps to terminal.execute with command scope", () => {
  const m = new ToolIntentManager();
  const req = m.mapToCapabilityRequest(
    { intentId: "i2", toolName: "execute_command", parameters: { command: "node --version" } },
    { actor: "a" }
  );
  assert.equal(req.capabilityId, "permission.terminal.execute");
  assert.equal(req.permission, "terminal.execute");
  assert.equal(req.resource.kind, "terminal");
  assert.equal(req.resource.command, "node --version");
});

test("unknown tool degrades to a denied-by-default permission", () => {
  const m = new ToolIntentManager();
  const req = m.mapToCapabilityRequest(
    { intentId: "i3", toolName: "not_a_tool", parameters: {} },
    { actor: "a" }
  );
  // external.write is not in the agent default allow-list -> denied.
  assert.equal(req.permission, "external.write");
  assert.equal(req.action, "IRREVERSIBLE_ACTION");
});

test("registered default tools cover read/reversible/irreversible classes", () => {
  const m = new ToolIntentManager();
  const names = m.listTools().map((t) => t.name);
  for (const n of ["read_file", "write_file", "execute_command", "git_commit", "save_memory"]) {
    assert.ok(names.includes(n), `missing default tool ${n}`);
  }
});

test("ToolResultNormalizer distinguishes success and failure", () => {
  const intent = { intentId: "i", toolName: "x", parameters: {} };
  const ok = ToolResultNormalizer.normalizeSuccess(intent, { value: 1 }, 5);
  assert.equal(ok.status, "SUCCESS");
  assert.deepEqual(ok.data, { value: 1 });

  const fail = ToolResultNormalizer.normalizeFailure(intent, new Error("bad"), 5);
  assert.equal(fail.status, "FAILURE");
  assert.equal(fail.error, "bad");
});
