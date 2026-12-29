/**
 * QUACK Phase 3 - Context Engine Tests
 *
 * Verifies provenance tracking, untrusted-input isolation, token budgeting,
 * and prompt compilation ordering.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentContextEngine } from "./context-engine.js";

test("context engine enforces token budget by pruning lowest-priority items", () => {
  const engine = new AgentContextEngine({ maxTokens: 100 });
  engine.addSystemDirective("SYS directive that is somewhat long but still within budget");
  // Add many low-priority items until pruned
  for (let i = 0; i < 50; i++) {
    engine.addFileContent(`file_${i}.md`, "x".repeat(50));
  }
  const compiled = engine.compileContext();
  assert.equal(compiled.prunedItemCount > 0, true);
  assert.ok(compiled.totalTokens <= 100);
  // System directive (priority 100) must be retained
  const retainedContents = compiled.retainedItems.map((i) => i.content);
  assert.ok(retainedContents.some((c) => c.startsWith("SYS directive")));
});

test("file and tool content are tagged as untrusted data", () => {
  const engine = new AgentContextEngine();
  engine.addFileContent("a.ts", "code");
  engine.addToolResult("run", "output", "SUCCESS");
  const items = engine.getAllItems();
  const fileItem = items.find((i) => i.provenance === "FILE");
  const toolItem = items.find((i) => i.provenance === "TOOL");
  assert.equal(fileItem!.trustLevel, "UNTRUSTED");
  assert.ok(fileItem!.content.includes("[FILE CONTENT"));
  assert.equal(toolItem!.trustLevel, "UNTRUSTED");
  assert.ok(toolItem!.content.includes("[TOOL RESULT"));
});

test("provenance is recorded per item", () => {
  const engine = new AgentContextEngine();
  engine.addSystemDirective("s");
  engine.addUserPrompt("u");
  engine.addObservation("o");
  engine.addRecalledMemory("k", "m");
  engine.addVerification("v");
  const provs = engine.getAllItems().map((i) => i.provenance);
  for (const p of ["SYSTEM", "USER", "OBSERVATION", "MEMORY", "VERIFICATION"] as const) {
    assert.ok(provs.includes(p), `missing provenance ${p}`);
  }
});

test("compileContext puts system directives first in output", () => {
  const engine = new AgentContextEngine();
  engine.addUserPrompt("user prompt");
  engine.addSystemDirective("system directive");
  const out = engine.compileContext().formattedPrompt;
  assert.ok(out.indexOf("system directive") < out.indexOf("user prompt"));
});

test("estimateTokens approximates char/4", () => {
  assert.ok(AgentContextEngine.estimateTokens("abcd") >= 1);
  assert.equal(AgentContextEngine.estimateTokens(""), 1);
});
