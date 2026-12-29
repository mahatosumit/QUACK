// test/harness/parse.test.ts
// Pure parser tests for harness JSONL streams.

import test from "node:test";
import assert from "node:assert/strict";
import { parseOpenCodeStream, parsePiStream, jsonLines } from "../../src/harness/parse.js";

test("jsonLines ignores blanks, diagnostics and malformed lines", () => {
  const events = jsonLines('{"a":1}\nnot json\n\n{"b":2}\n');
  assert.deepEqual(events, [{ a: 1 }, { b: 2 }]);
});

test("opencode stream: text, session, usage and cost are extracted", () => {
  const raw = [
    JSON.stringify({ type: "step_start", sessionID: "ses_1", part: { type: "step-start" } }),
    JSON.stringify({ type: "text", sessionID: "ses_1", part: { type: "text", text: "hello " } }),
    JSON.stringify({ type: "text", sessionID: "ses_1", part: { type: "text", text: "world" } }),
    JSON.stringify({ type: "step_finish", sessionID: "ses_1", part: { type: "step-finish", cost: 0.5, tokens: { input: 10, output: 5 } } }),
    JSON.stringify({ type: "step_finish", sessionID: "ses_1", part: { type: "step-finish", cost: 0.25, tokens: { input: 3, output: 2 } } }),
  ].join("\n");
  const parsed = parseOpenCodeStream(raw);
  assert.equal(parsed.text, "hello world");
  assert.equal(parsed.sessionId, "ses_1");
  assert.equal(parsed.usage.tokensIn, 13);
  assert.equal(parsed.usage.tokensOut, 7);
  assert.equal(parsed.usage.costUsd, 0.75);
  assert.deepEqual(parsed.errors, []);
});

test("opencode stream: error events are recorded, tool file paths become artifacts", () => {
  const raw = [
    JSON.stringify({ type: "step_start", sessionID: "ses_2", part: { type: "step-start" } }),
    JSON.stringify({ type: "tool_use", sessionID: "ses_2", part: { type: "tool", tool: "write", state: { input: { filePath: "/ws/a.ts" } } } }),
    JSON.stringify({ type: "tool_use", sessionID: "ses_2", part: { type: "tool", tool: "write", state: { input: { filePath: "/ws/a.ts" } } } }),
    JSON.stringify({ type: "tool_use", sessionID: "ses_2", part: { type: "tool", tool: "edit", state: { input: { filePath: "/ws/b.ts" } } } }),
    JSON.stringify({ type: "error", sessionID: "ses_2", error: { type: "provider.quota", message: "out of credits" } }),
  ].join("\n");
  const parsed = parseOpenCodeStream(raw);
  assert.deepEqual(parsed.errors, ["out of credits"]);
  assert.equal(parsed.toolCalls, 3);
  assert.deepEqual(parsed.artifacts.map((a) => a.path), ["/ws/a.ts", "/ws/b.ts"]);
});

test("pi stream: session header, authoritative message_end text beats deltas", () => {
  const raw = [
    JSON.stringify({ type: "session", version: 3, id: "pi-session-1", cwd: "/ws" }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "par" }, usage: { input: 4, output: 1 } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final answer" }], usage: { input: 12, output: 3 } } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  const parsed = parsePiStream(raw);
  assert.equal(parsed.text, "final answer");
  assert.equal(parsed.sessionId, "pi-session-1");
  assert.equal(parsed.usage.tokensIn, 12);
  assert.equal(parsed.usage.tokensOut, 3);
});

test("pi stream: deltas are the fallback when the stream is cut before message_end", () => {
  const raw = [
    JSON.stringify({ type: "session", id: "s" }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } }),
  ].join("\n");
  assert.equal(parsePiStream(raw).text, "partial");
});

test("pi stream: an assistant turn ending in error is recorded even when the process exits 0", () => {
  const raw = [
    JSON.stringify({ type: "session", id: "s" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "400: context overflow" } }),
    JSON.stringify({ type: "compaction_end", reason: "overflow", aborted: false, errorMessage: "Context overflow recovery failed" }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  const parsed = parsePiStream(raw);
  assert.equal(parsed.text, "");
  assert.ok(parsed.errors.some((e) => e.includes("context overflow")));
  assert.ok(parsed.errors.some((e) => e.includes("compaction failed")));
});

test("pi stream: tool args become artifacts and retry exhaustion becomes an error", () => {
  const raw = [
    JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "write", args: { path: "/ws/x.ts" } }),
    JSON.stringify({ type: "tool_execution_start", toolCallId: "c2", toolName: "write", args: { path: "/ws/x.ts" } }),
    JSON.stringify({ type: "tool_execution_start", toolCallId: "c3", toolName: "write", args: { path: "/ws/y.ts" } }),
    JSON.stringify({ type: "auto_retry_end", success: false, finalError: "529 overloaded" }),
  ].join("\n");
  const parsed = parsePiStream(raw);
  assert.deepEqual(parsed.artifacts.map((a) => a.path), ["/ws/x.ts", "/ws/y.ts"]);
  assert.deepEqual(parsed.errors, ["529 overloaded"]);
  assert.equal(parsed.toolCalls, 3);
});
