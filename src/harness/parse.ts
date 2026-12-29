// FORGE Harness Output Parsers
// Pure JSONL parsers for harness event streams. They never trust a harness's
// self-reported success: callers combine parsed evidence with the process exit
// code and their own verification.

import type { HarnessArtifact, HarnessUsage } from "./types.js";

export interface ParsedHarnessStream {
  readonly text: string;
  readonly sessionId: string | null;
  readonly usage: HarnessUsage;
  readonly artifacts: readonly HarnessArtifact[];
  readonly errors: readonly string[];
  readonly toolCalls: number;
}

export function emptyParsed(): ParsedHarnessStream {
  return { text: "", sessionId: null, usage: {}, artifacts: [], errors: [], toolCalls: 0 };
}

/** Split JSONL defensively: ignore blank lines and non-JSON diagnostics. */
export function jsonLines(raw: string): unknown[] {
  const out: unknown[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || !(trimmed.startsWith("{") || trimmed.startsWith("["))) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // A harness may interleave human diagnostics; never fail the parse on them.
    }
  }
  return out;
}

type Json = Record<string, unknown>;

function asRecord(v: unknown): Json | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function fileArtifact(path: string | undefined): HarnessArtifact | null {
  if (!path) return null;
  return { path, kind: "file" };
}

/**
 * OpenCode `run --format json` stream.
 * Observed events: step_start | text | step_finish | error, each carrying a
 * sessionID and a `part`; tool parts carry their state under `part.state`.
 */
export function parseOpenCodeStream(raw: string): ParsedHarnessStream {
  let text = "";
  let sessionId: string | null = null;
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  let sawUsage = false;
  let toolCalls = 0;
  const artifacts: HarnessArtifact[] = [];
  const errors: string[] = [];

  for (const event of jsonLines(raw)) {
    const e = asRecord(event);
    if (!e) continue;
    const sid = str(e["sessionID"]);
    if (sid && !sessionId) sessionId = sid;
    const type = str(e["type"]);
    if (type === "error") {
      const err = asRecord(e["error"]);
      const message = str(err?.["message"]) ?? "opencode error";
      errors.push(message.slice(0, 4000));
      continue;
    }
    const part = asRecord(e["part"]);
    if (!part) continue;
    const partType = str(part["type"]);
    if (partType === "text") {
      text += str(part["text"]) ?? "";
    } else if (partType === "step-finish") {
      const tokens = asRecord(part["tokens"]);
      const inTok = num(tokens?.["input"]);
      const outTok = num(tokens?.["output"]);
      if (inTok !== undefined) {
        tokensIn += inTok;
        sawUsage = true;
      }
      if (outTok !== undefined) {
        tokensOut += outTok;
        sawUsage = true;
      }
      const cost = num(part["cost"]);
      if (cost !== undefined) costUsd += cost;
    } else if (partType && partType.startsWith("tool")) {
      toolCalls++;
      const state = asRecord(part["state"]);
      const input = asRecord(state?.["input"]) ?? asRecord(part["input"]);
      const artifact = fileArtifact(
        str(input?.["filePath"]) ?? str(input?.["path"]) ?? str(input?.["file_path"]),
      );
      if (artifact && !artifacts.some((a) => a.path === artifact.path)) artifacts.push(artifact);
    }
  }

  const usage: HarnessUsage = {
    ...(sawUsage ? { tokensIn, tokensOut } : {}),
    ...(costUsd > 0 ? { costUsd } : {}),
  };
  return { text, sessionId, usage, artifacts, errors, toolCalls };
}

interface PiContentBlock {
  readonly type?: string;
  readonly text?: string;
}

/**
 * Pi `--mode json` stream.
 * Documented framing: a session header, then agent/turn/message/tool events.
 * The authoritative assistant text is `message_end.message.content`, so deltas
 * are only a fallback when a stream is cut short.
 */
export function parsePiStream(raw: string): ParsedHarnessStream {
  let deltaText = "";
  let finalText = "";
  let sessionId: string | null = null;
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  let sawUsage = false;
  let toolCalls = 0;
  const artifacts: HarnessArtifact[] = [];
  const errors: string[] = [];

  for (const event of jsonLines(raw)) {
    const e = asRecord(event);
    if (!e) continue;
    const type = str(e["type"]);
    if (type === "session") {
      sessionId = str(e["id"]) ?? sessionId;
      continue;
    }
    if (type === "message_update") {
      const assistant = asRecord(e["assistantMessageEvent"]);
      if (str(assistant?.["type"]) === "text_delta") {
        deltaText += str(assistant?.["delta"]) ?? "";
      }
      const usage = asRecord(e["usage"]);
      const inTok = num(usage?.["input"]);
      const outTok = num(usage?.["output"]);
      if (inTok !== undefined) {
        tokensIn = inTok;
        sawUsage = true;
      }
      if (outTok !== undefined) {
        tokensOut = outTok;
        sawUsage = true;
      }
      const cost = asRecord(usage?.["cost"]);
      const total = num(cost?.["total"]);
      if (total !== undefined) costUsd = total;
      continue;
    }
    if (type === "message_end") {
      const message = asRecord(e["message"]);
      if (str(message?.["role"]) !== "assistant") continue;
      if (str(message?.["stopReason"]) === "error") {
        errors.push(str(message?.["errorMessage"]) ?? "pi assistant turn ended in error");
        continue;
      }
      const content = Array.isArray(message?.["content"]) ? (message["content"] as PiContentBlock[]) : [];
      const textParts = content.filter((c) => c && c.type === "text" && typeof c.text === "string");
      if (textParts.length > 0) finalText += textParts.map((c) => c.text).join("");
      const usage = asRecord(message?.["usage"]);
      const inTok = num(usage?.["input"]);
      const outTok = num(usage?.["output"]);
      if (inTok !== undefined) {
        tokensIn = inTok;
        sawUsage = true;
      }
      if (outTok !== undefined) {
        tokensOut = outTok;
        sawUsage = true;
      }
      const cost = asRecord(usage?.["cost"]);
      const total = num(cost?.["total"]);
      if (total !== undefined) costUsd = total;
      continue;
    }
    if (type === "tool_execution_start") {
      toolCalls++;
      const args = asRecord(e["args"]);
      const artifact = fileArtifact(
        str(args?.["path"]) ?? str(args?.["file_path"]) ?? str(args?.["filePath"]),
      );
      if (artifact && !artifacts.some((a) => a.path === artifact.path)) artifacts.push(artifact);
      continue;
    }
    if (type === "auto_retry_end" && e["success"] === false) {
      errors.push(str(e["finalError"]) ?? "pi retry exhausted");
      continue;
    }
    if (type === "extension_error") {
      errors.push(str(e["error"]) ?? "pi extension error");
      continue;
    }
    if (type === "compaction_end" && str(e["errorMessage"])) {
      errors.push(`compaction failed: ${str(e["errorMessage"])}`);
    }
  }

  const usage: HarnessUsage = {
    ...(sawUsage ? { tokensIn, tokensOut } : {}),
    ...(costUsd > 0 ? { costUsd } : {}),
  };
  return { text: finalText.length > 0 ? finalText : deltaText, sessionId, usage, artifacts, errors, toolCalls };
}
