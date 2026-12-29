// FORGE MCP SERVER — Forge as a Model Context Protocol server (Phase 1,
// platform-parity). Line-delimited JSON-RPC 2.0 over stdio.
//
// This module is a thin, pure protocol + dispatch engine: it carries NO
// effect seams (no fetch, no node:http, no child_process — enforced by
// lint-core SEAM_RULES). Every tool dispatches through the injected
// McpApiGateway, which the CLI implements over the security-audited
// loopback ForgeApi. The MCP server is therefore a remote-control VIEW of
// the governed runtime — never a new execution path, and it can never
// write the ledger or resolve an escalation (approvals stay
// human-operated: web console + `forge approve`).
//
// Charter (mirror of the MCP client): malformed input from the client —
// which is model-influenced and therefore untrusted — must never crash
// the host. Every malformed frame yields a well-formed JSON-RPC error (or
// is ignored, for notifications) and the server keeps serving.

import { z } from "zod";
import type { McpToolDefinition, McpToolCallResult } from "./types.js";
import { truncateUtf8 } from "./bounds.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
const FRAME_MAX_BYTES = 4 * 1024 * 1024; // matches the client's maxMessageBytes
const RESPONSE_TEXT_MAX = 1_000_000; // 1 MiB tool-response cap
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MISSION_ID_RE = /^mis_[0-9A-HJKMNP-TV-Z]{26}$/; // ULID domain (contracts/base.ts)

// ---------------------------------------------------------------------------
// Gateway — the loopback-API subset the tool surface maps onto.
// Implemented by the CLI (an allowed loopback-fetch seam); faked in tests.
// ---------------------------------------------------------------------------
export interface McpApiGateway {
  health(signal?: AbortSignal): Promise<unknown>;
  listMissions(signal?: AbortSignal): Promise<unknown>;
  createMission(args: { intent: string; authorityLevel?: "read-only" | "safe-dev"; verificationLevel?: string }, signal?: AbortSignal): Promise<unknown>;
  missionStatus(missionId: string, signal?: AbortSignal): Promise<unknown>;
  missionRecords(missionId: string, signal?: AbortSignal): Promise<unknown>;
  sendDirective(missionId: string, content: string, signal?: AbortSignal): Promise<unknown>;
  stopMission(missionId: string, signal?: AbortSignal): Promise<unknown>;
  listEscalations(missionId: string, signal?: AbortSignal): Promise<unknown>;
  getReceipt(missionId: string, signal?: AbortSignal): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Tool surface (v1) — every world-affecting op reaches the world through
// the gateway → ForgeApi → Engine → proposal channel → gate.
// No escalation-decision tool exists: an MCP client is agent-driven by
// definition and must never be able to expand its own authority.
// ---------------------------------------------------------------------------
const MissionIdArg = z.string().refine((s) => MISSION_ID_RE.test(s), {
  message: "missionId must match mis_ + 26 Crockford-base32 chars",
});

const EmptyArgs = z.object({});
const MissionRefArgs = z.object({ missionId: MissionIdArg });
const MissionStartArgs = z.object({
  intent: z.string().min(1).max(8000),
  // Broad/custom authority is operator-owned and cannot be selected by an
  // agent-driven MCP caller. Those envelopes remain available on the local
  // CLI/web surfaces where a human can review the scope.
  authorityLevel: z.enum(["read-only", "safe-dev"]).optional(),
  verificationLevel: z.enum(["basic", "standard", "strict", "custom"]).optional(),
});
const DirectiveArgs = z.object({
  missionId: MissionIdArg,
  content: z.string().min(1).max(8192),
});

interface ToolSpec {
  name: string;
  description: string;
  inputSchema: McpToolDefinition["inputSchema"];
  schema: z.ZodTypeAny;
  run: (args: any, signal: AbortSignal) => Promise<unknown>;
}

function describe(violations: z.ZodIssue[]): string {
  return violations.map((vi) => `${vi.path.join(".") || "(root)"}: ${vi.message}`).join("; ");
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
export interface ForgeMcpServerOptions {
  gateway: McpApiGateway;
  /** stdio input (default: process.stdin) */
  input?: NodeJS.ReadableStream;
  /** stdio output (default: process.stdout) */
  output?: NodeJS.WritableStream;
  serverInfo?: { name: string; version: string };
  /** per tool-call bound (default 60 s) */
  requestTimeoutMs?: number;
  /** diagnostics sink (default: process.stderr). stdout is the JSON-RPC channel. */
  log?: (line: string) => void;
}

interface JsonRpcError {
  code: number;
  message: string;
}

export class ForgeMcpServer {
  private readonly gateway: McpApiGateway;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly serverInfo: { name: string; version: string };
  private readonly requestTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly tools = new Map<string, ToolSpec>();
  private lifecycle: "created" | "initialized" | "ready" = "created";
  private readonly inFlight = new Map<string | number, { controller: AbortController; cancelled: boolean }>();
  private lineBuf = "";
  private closed = false;
  private closeResolve: (() => void) | null = null;
  private readonly closedPromise: Promise<void>;

  constructor(opts: ForgeMcpServerOptions) {
    this.gateway = opts.gateway;
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
    this.serverInfo = opts.serverInfo ?? { name: "forge", version: "0.0.1" };
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.log = opts.log ?? ((line: string) => process.stderr.write(line + "\n"));
    this.closedPromise = new Promise((resolve) => {
      this.closeResolve = resolve;
    });
    this.registerTools();
  }

  private registerTools(): void {
    const g = this.gateway;
    const specs: ToolSpec[] = [
      {
        name: "forge_health",
        description: "Runtime + provider health of the FORGE control plane (read-only).",
        inputSchema: { type: "object", properties: {} },
        schema: EmptyArgs,
        run: (_a, signal) => g.health(signal),
      },
      {
        name: "forge_mission_start",
        description:
          "Start a governed FORGE mission for an intent. The mission runs through the full governed loop (proposal channel, authority gate, runtime-authored observations, tiered verification). Returns immediately with the mission id.",
        inputSchema: {
          type: "object",
          properties: {
            intent: { type: "string", description: "What the mission must accomplish (1..8000 chars)." },
            authorityLevel: { type: "string", enum: ["read-only", "safe-dev"] },
            verificationLevel: { type: "string", enum: ["basic", "standard", "strict", "custom"] },
          },
          required: ["intent"],
        },
        schema: MissionStartArgs,
        run: (a, signal) => g.createMission({ intent: a.intent, authorityLevel: a.authorityLevel, verificationLevel: a.verificationLevel }, signal),
      },
      {
        name: "forge_mission_list",
        description: "List all missions with status, goal, and record counts (read-only).",
        inputSchema: { type: "object", properties: {} },
        schema: EmptyArgs,
        run: (_a, signal) => g.listMissions(signal),
      },
      {
        name: "forge_mission_status",
        description: "Current status of one mission, including pending authority escalations (read-only).",
        inputSchema: { type: "object", properties: { missionId: { type: "string" } }, required: ["missionId"] },
        schema: MissionRefArgs,
        run: (a, signal) => g.missionStatus(a.missionId, signal),
      },
      {
        name: "forge_mission_log",
        description: "The mission's ledger records (runtime-authored observations, proposals, verdicts — the system of record), not the model's narration (read-only).",
        inputSchema: { type: "object", properties: { missionId: { type: "string" } }, required: ["missionId"] },
        schema: MissionRefArgs,
        run: (a, signal) => g.missionRecords(a.missionId, signal),
      },
      {
        name: "forge_mission_directive",
        description: "Send a follow-up user directive to an open mission (same surface as the web console).",
        inputSchema: {
          type: "object",
          properties: { missionId: { type: "string" }, content: { type: "string", description: "Directive text (1..8192 chars)." } },
          required: ["missionId", "content"],
        },
        schema: DirectiveArgs,
        run: (a, signal) => g.sendDirective(a.missionId, a.content, signal),
      },
      {
        name: "forge_mission_stop",
        description: "Stop an open mission; it is closed with closure 'blocked' (same surface as the web console stop button).",
        inputSchema: { type: "object", properties: { missionId: { type: "string" } }, required: ["missionId"] },
        schema: MissionRefArgs,
        run: (a, signal) => g.stopMission(a.missionId, signal),
      },
      {
        name: "forge_escalations_list",
        description:
          "List pending authority escalations for a mission (read-only). Approvals are deliberately NOT available over MCP — they remain on the human-operated surfaces (web console, `forge approve`).",
        inputSchema: { type: "object", properties: { missionId: { type: "string" } }, required: ["missionId"] },
        schema: MissionRefArgs,
        run: (a, signal) => g.listEscalations(a.missionId, signal),
      },
      {
        name: "forge_receipt_get",
        description: "Fetch the mission's cryptographic receipt with an independent hash-chain verification result (read-only).",
        inputSchema: { type: "object", properties: { missionId: { type: "string" } }, required: ["missionId"] },
        schema: MissionRefArgs,
        run: (a, signal) => g.getReceipt(a.missionId, signal),
      },
    ];
    for (const s of specs) this.tools.set(s.name, s);
  }

  start(): void {
    this.input.on("data", (chunk: Buffer | string) => {
      this.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    // "end"/"close" are handled by the embedding process (CLI), which drives
    // clean shutdown of the loopback API.
  }

  /** Stop reading input. Idempotent. */
  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      try {
        this.input.removeAllListeners("data");
        (this.input as { pause?: () => void }).pause?.();
      } catch { /* stream already gone */ }
      for (const request of this.inFlight.values()) {
        request.cancelled = true;
        request.controller.abort();
      }
      this.closeResolve?.();
    }
    return this.closedPromise;
  }

  private write(frame: unknown): void {
    try {
      this.output.write(JSON.stringify(frame) + "\n");
    } catch (e) {
      this.log(`forge-mcp: write failed: ${String((e as Error)?.message ?? e)}`);
    }
  }

  private respondError(id: string | number | null, code: number, message: string): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message } satisfies JsonRpcError });
  }

  private respondResult(id: string | number, result: unknown): void {
    this.write({ jsonrpc: "2.0", id, result });
  }

  private onData(chunk: Buffer): void {
    this.lineBuf += chunk.toString("utf8");
    let nl: number;
    while ((nl = this.lineBuf.indexOf("\n")) >= 0) {
      const line = this.lineBuf.slice(0, nl);
      this.lineBuf = this.lineBuf.slice(nl + 1);
      this.handleLine(line);
    }
    if (Buffer.byteLength(this.lineBuf, "utf8") > FRAME_MAX_BYTES) {
      this.lineBuf = "";
      this.respondError(null, -32700, "Parse error: frame exceeds 4 MiB limit");
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (Buffer.byteLength(trimmed, "utf8") > FRAME_MAX_BYTES) {
      this.respondError(null, -32700, "Parse error: frame exceeds 4 MiB limit");
      return;
    }

    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.respondError(null, -32700, "Parse error");
      return;
    }

    // JSON-RPC 2.0 request/notification: a single object with string method.
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      this.respondError(null, -32600, "Invalid Request");
      return;
    }
    const req = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      this.respondError(isId(req.id) ? req.id : null, -32600, "Invalid Request");
      return;
    }
    const id: string | number | null = isId(req.id) ? req.id : null;

    // Notifications: never answered, never dispatched beyond known ones.
    if (id === null) {
      if (req.method === "notifications/initialized") {
        if (this.lifecycle === "initialized") this.lifecycle = "ready";
        return;
      }
      if (req.method === "notifications/cancelled") {
        const params = typeof req.params === "object" && req.params !== null ? req.params as { requestId?: unknown } : {};
        if (isId(params.requestId)) {
          const request = this.inFlight.get(params.requestId);
          if (request) {
            request.cancelled = true;
            request.controller.abort();
          }
        }
        return;
      }
      return; // unknown notification: ignore silently
    }

    void this.dispatch(id, req.method, req.params).catch((e) => {
      this.log(`forge-mcp: internal dispatch error: ${String((e as Error)?.message ?? e)}`);
      this.respondError(id, -32603, "Internal error");
    });
  }

  private async dispatch(id: string | number, method: string, params: unknown): Promise<void> {
    switch (method) {
      case "initialize":
        if (this.lifecycle !== "created") {
          this.respondError(id, -32600, "Invalid Request: initialize may only be called once");
          return;
        }
        this.lifecycle = "initialized";
        this.respondResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.serverInfo,
        });
        return;
      case "ping":
        this.respondResult(id, {});
        return;
      case "tools/list":
      case "tools/call":
        if (this.lifecycle !== "ready") {
          this.respondError(id, -32002, "Server not initialized");
          return;
        }
        if (method === "tools/call") {
          await this.handleToolCall(id, params);
          return;
        }
        this.respondResult(id, {
          tools: Array.from(this.tools.values()).map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
        return;
      default:
        this.respondError(id, -32601, `Method not found: ${method}`);
    }
  }

  private async handleToolCall(id: string | number, params: unknown): Promise<void> {
    const p = (typeof params === "object" && params !== null ? params : {}) as { name?: unknown; arguments?: unknown };
    if (typeof p.name !== "string") {
      this.respondError(id, -32602, "Invalid params: tools/call requires a string 'name'");
      return;
    }
    const spec = this.tools.get(p.name);
    if (!spec) {
      this.respondError(id, -32602, `Unknown tool: ${p.name}`);
      return;
    }
    const args = p.arguments === undefined ? {} : p.arguments;
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      this.respondError(id, -32602, "Invalid params: 'arguments' must be an object");
      return;
    }
    const parsed = spec.schema.safeParse(args);
    if (!parsed.success) {
      this.respondResult(id, toolResult(`invalid arguments: ${describe(parsed.error.issues)}`, true));
      return;
    }
    const request = { controller: new AbortController(), cancelled: false };
    this.inFlight.set(id, request);
    let timedOut = false;
    try {
      const data = await withTimeout(
        spec.run(parsed.data as any, request.controller.signal),
        this.requestTimeoutMs,
        p.name,
        () => { timedOut = true; request.controller.abort(); },
        request.controller.signal,
      );
      if (!request.cancelled) this.respondResult(id, toolResult(toText(data), false));
    } catch (e) {
      if (!request.cancelled || timedOut) {
        this.respondResult(id, toolResult(`error: ${String((e as Error)?.message ?? e)}`, true));
      }
    } finally {
      this.inFlight.delete(id);
    }
  }
}

function isId(v: unknown): v is string | number {
  return typeof v === "string" || typeof v === "number";
}

function toText(data: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(data, null, 2);
  } catch {
    text = String(data);
  }
  return truncateUtf8(text, RESPONSE_TEXT_MAX).text;
}

function toolResult(text: string, isError: boolean): McpToolCallResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string, onTimeout: () => void, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} cancelled`));
    };
    const t = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      onTimeout();
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { if (!settled) { settled = true; cleanup(); resolve(v); } },
      (e) => { if (!settled) { settled = true; cleanup(); reject(e); } },
    );
  });
}
