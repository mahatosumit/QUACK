// MCP SERVER protocol regression (Phase 1, platform-parity).
// Drives ForgeMcpServer over real line-delimited JSON-RPC pipes with a fake
// gateway. Asserts OBSERVABLE PROTOCOL BEHAVIOR (frames in/out), never
// implementation text: handshake, tool surface, dispatch, and the
// "malformed input never crashes the host" charter (mirror of the MCP
// client invariant) — every malformed frame must yield the specified
// JSON-RPC error and the server must keep serving.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { ForgeMcpServer, type McpApiGateway } from "../../src/mcp/server.js";

const MISSION_ID = "mis_01ARZ3NDEK8VFWPQ2SJH7X9YRC"; // valid ULID domain (mis_ + 26 Crockford)

class FakeGateway implements McpApiGateway {
  calls: string[] = [];
  failNext: Error | null = null;
  responsePayload: unknown = null;
  slowHealth = false;
  healthAborted = false;
  health(signal?: AbortSignal) {
    if (!this.slowHealth) return this.route("health");
    return new Promise<unknown>((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        this.healthAborted = true;
        reject(new Error("health aborted"));
      }, { once: true });
    });
  }
  listMissions() { return this.route("listMissions"); }
  createMission(a: { intent: string }) { return this.route("createMission:" + a.intent); }
  missionStatus(id: string) { return this.route("missionStatus:" + id); }
  missionRecords(id: string) { return this.route("missionRecords:" + id); }
  sendDirective(id: string, c: string) { return this.route("sendDirective:" + id + ":" + c); }
  stopMission(id: string) { return this.route("stopMission:" + id); }
  listEscalations(id: string) { return this.route("listEscalations:" + id); }
  getReceipt(id: string) { return this.route("getReceipt:" + id); }
  private async route(name: string): Promise<unknown> {
    if (this.failNext) { const e = this.failNext; this.failNext = null; throw e; }
    this.calls.push(name);
    return this.responsePayload ?? { tool: name };
  }
}

interface Harness {
  gw: FakeGateway;
  raw: (line: string) => void;
  /** send a request, resolve with the response frame for THIS id (side frames are captured) */
  req: (method: string, params?: unknown, id?: string | number) => Promise<any>;
  notif: (method: string, params?: unknown) => void;
  /** frames observed outside of matched responses (parse errors etc.); resets the buffer */
  sideFrames: () => any[];
  /** true if no frame of any kind arrives within the window */
  noFrame: (ms?: number) => Promise<boolean>;
  close: () => Promise<void>;
}

function makeHarness(): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const gw = new FakeGateway();
  const server = new ForgeMcpServer({
    gateway: gw,
    input,
    output,
    serverInfo: { name: "forge", version: "0.0.1" },
    requestTimeoutMs: 2_000,
  });
  server.start();

  const pending = new Map<string | number, unknown>(); // id -> response frame (undefined = awaited)
  const side: any[] = [];
  let buf = "";
  const notifiers: Array<() => void> = [];
  output.on("data", (c: Buffer) => {
    buf += c.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let f: any;
      try { f = JSON.parse(line); } catch { f = { __raw: line }; }
      const id = f && typeof f === "object" && !Array.isArray(f) ? (f as any).id : undefined;
      if (id !== undefined && pending.has(id)) {
        pending.set(id, f); // matched response; waiter picks it up
      } else {
        side.push(f); // parse errors (id null), stray frames, or unmatched
      }
      // run every waiting poller once (each re-queues itself if unsatisfied)
      const toRun = notifiers.splice(0);
      for (const w of toRun) w();
    }
  });

  let nextId = 1;
  const raw = (line: string) => input.write(line + "\n");
  const req = (method: string, params?: unknown, id?: string | number): Promise<any> => {
    const rid = id ?? nextId++;
    // Register the waiter BEFORE writing: with in-process PassThrough pipes the
    // whole request→response chain can execute synchronously inside write().
    let rejFn: (e: Error) => void = () => {};
    let resFn: (f: any) => void = () => {};
    const framePromise = new Promise<any>((res, rej) => { resFn = res; rejFn = rej; });
    const timer = setTimeout(() => {
      pending.delete(rid);
      rejFn(new Error(`no response for id ${rid} within 3000ms (method=${method})`));
    }, 3_000);
    pending.set(rid, undefined); // mark "awaiting this id" so the frame router matches
    const poll = () => {
      const f = pending.get(rid);
      if (f !== undefined) {
        clearTimeout(timer);
        pending.delete(rid);
        resFn(f);
      } else {
        notifiers.push(poll);
      }
    };
    poll();
    raw(JSON.stringify({ jsonrpc: "2.0", id: rid, method, ...(params !== undefined ? { params } : {}) }));
    return framePromise;
  };
  const notif = (method: string, params?: unknown) =>
    raw(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }));
  const noFrame = async (ms = 400): Promise<boolean> => {
    await new Promise((r) => setTimeout(r, ms));
    return side.length === 0;
  };

  return {
    gw,
    raw,
    req,
    notif,
    sideFrames: () => side.splice(0),
    noFrame,
    close: () => server.close(),
  };
}

const V1_TOOLS = [
  "forge_health",
  "forge_mission_start",
  "forge_mission_list",
  "forge_mission_status",
  "forge_mission_log",
  "forge_mission_directive",
  "forge_mission_stop",
  "forge_escalations_list",
  "forge_receipt_get",
].sort();

test("lifecycle: tools are unavailable before initialize and initialized notification", async () => {
  const h = makeHarness();
  try {
    const beforeInit = await h.req("tools/list");
    assert.equal(beforeInit.error?.code, -32002);
    assert.equal(h.gw.calls.length, 0);

    const init = await h.req("initialize", {});
    assert.equal(init.error, undefined);
    const beforeReady = await h.req("tools/list");
    assert.equal(beforeReady.error?.code, -32002);

    h.notif("notifications/initialized", {});
    const ready = await h.req("tools/list");
    assert.equal(ready.error, undefined);
  } finally {
    await h.close();
  }
});

test("handshake: initialize returns protocolVersion + forge serverInfo; initialized notification elicits no response", async () => {
  const h = makeHarness();
  try {
    const init = await h.req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.error, undefined, `initialize must not error: ${JSON.stringify(init.error)}`);
    assert.equal(init.result.protocolVersion, "2024-11-05");
    assert.equal(init.result.serverInfo.name, "forge");
    assert.equal(typeof init.result.serverInfo.version, "string");
    assert.ok(init.result.capabilities && init.result.capabilities.tools, "must advertise tools capability");

    h.notif("notifications/initialized", {});
    assert.ok(await h.noFrame(400), "notifications/initialized is a notification — no response frame");
  } finally {
    await h.close();
  }
});

test("tools/list: exactly the 9 v1 tools, each with an inputSchema; no escalation-decision tool (approvals stay human-operated)", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    const list = await h.req("tools/list");
    assert.equal(list.error, undefined);
    const names = (list.result.tools as Array<{ name: string; inputSchema?: unknown }>).map((t) => t.name).sort();
    assert.deepEqual(names, V1_TOOLS, "tool surface must be exactly the v1 set");
    for (const t of list.result.tools as Array<{ name: string; inputSchema?: { type?: string } }>) {
      assert.ok(t.inputSchema && t.inputSchema.type === "object", `${t.name} must declare an object inputSchema`);
    }
    // governance invariant: nothing in the surface can resolve an escalation
    for (const n of names) {
      assert.ok(!/approv|decid|grant/i.test(n), `tool "${n}" would grant agent-operated authority decisions`);
    }
  } finally {
    await h.close();
  }
});

test("tools/call: dispatches to the governed gateway and returns the API payload as text content", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    const r = await h.req("tools/call", { name: "forge_mission_status", arguments: { missionId: MISSION_ID } });
    assert.equal(r.error, undefined, JSON.stringify(r.error));
    assert.equal(r.result.isError, undefined, "success path must not be marked isError");
    assert.ok(Array.isArray(r.result.content) && r.result.content.length >= 1);
    const parsed = JSON.parse(r.result.content[0]!.text as string);
    assert.equal(parsed.tool, "missionStatus:" + MISSION_ID, "gateway must receive the exact tool args");
    assert.equal(h.gw.calls[h.gw.calls.length - 1], "missionStatus:" + MISSION_ID);
  } finally {
    await h.close();
  }
});

test("tools/call: response cap is measured in UTF-8 bytes", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    h.gw.responsePayload = { value: "😀".repeat(300_000) };
    const r = await h.req("tools/call", { name: "forge_health", arguments: {} });
    assert.equal(r.error, undefined);
    const text = r.result.content[0].text as string;
    assert.ok(new TextEncoder().encode(text).byteLength <= 1_000_000);
    assert.match(text, /\[truncated\]$/);
  } finally {
    await h.close();
  }
});

test("governance: missionId outside the mis_<26 Crockford> domain is rejected before dispatch (no gateway call)", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    for (const evil of ["../secrets", "mis_short", "rec_" + "0".repeat(26), "mis_" + "Z".repeat(26) + "EXTRA", "mis_01ARZ3NDEK8VFWPQ2SJH7X9Y"]) {
      const r = await h.req("tools/call", { name: "forge_receipt_get", arguments: { missionId: evil } });
      assert.ok(r.result && r.result.isError === true, `missionId ${JSON.stringify(evil)} must be rejected as isError`);
    }
    assert.equal(h.gw.calls.length, 0, "rejected IDs must never reach the gateway");
  } finally {
    await h.close();
  }
});

test("invalid tool arguments (schema failure) → isError result, server keeps serving", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    const r = await h.req("tools/call", { name: "forge_mission_start", arguments: { intent: 42 } });
    assert.ok(r.result && r.result.isError === true, "schema-invalid args must come back as isError (model-correctable)");
    assert.equal(h.gw.calls.filter((c) => c.startsWith("createMission")).length, 0);
    const ping = await h.req("ping");
    assert.equal(ping.error, undefined, "server must keep serving after invalid args");
  } finally {
    await h.close();
  }
});

test("governance: MCP cannot request full-dev or custom authority without an operator-owned envelope", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    for (const authorityLevel of ["full-dev", "custom"]) {
      const r = await h.req("tools/call", {
        name: "forge_mission_start",
        arguments: { intent: "perform a broad change", authorityLevel },
      });
      assert.ok(r.result?.isError === true, `${authorityLevel} must be rejected at the MCP boundary`);
    }
    assert.equal(h.gw.calls.filter((c) => c.startsWith("createMission")).length, 0, "broad authority must never reach the gateway");
  } finally {
    await h.close();
  }
});

test("unknown tool → JSON-RPC error; server keeps serving", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    const r = await h.req("tools/call", { name: "forge_escalation_approve", arguments: {} });
    assert.ok(r.error, "unknown tool must be a JSON-RPC error");
    assert.match(r.error.message, /forge_escalation_approve/);
    const ping = await h.req("ping");
    assert.equal(ping.error, undefined);
  } finally {
    await h.close();
  }
});

test("malformed JSON frame → -32700 parse error (id null); server keeps serving", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.sideFrames(); // reset buffer
    h.raw("this is not json {{{");
    const ping = await h.req("ping"); // must still be answered despite the garbage
    assert.equal(ping.error, undefined, "server must keep serving after malformed JSON");
    await new Promise((r) => setTimeout(r, 150)); // allow the parse-error frame to land
    const side = h.sideFrames();
    const parseErr = side.find((f: any) => f && f.error && f.error.code === -32700 && f.id === null);
    assert.ok(parseErr, `expected a -32700 parse-error frame with null id, got ${JSON.stringify(side)}`);
  } finally {
    await h.close();
  }
});

test("unknown method (with id) → -32601; unknown notification → no response; both leave the server serving", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    const r = await h.req("tools/destroy", {});
    assert.ok(r.error && r.error.code === -32601, `unknown method must be -32601, got ${JSON.stringify(r.error)}`);
    h.sideFrames(); // reset
    h.notif("notifications/does-not-exist", {});
    assert.ok(await h.noFrame(400), "unknown notification must be ignored silently");
    const ping = await h.req("ping");
    assert.equal(ping.error, undefined);
  } finally {
    await h.close();
  }
});

test("tools/call without id (notification) → no response and no dispatch", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    h.notif("tools/call", { name: "forge_health", arguments: {} });
    assert.ok(await h.noFrame(400), "notification must not produce a response frame");
    assert.equal(h.gw.calls.length, 0, "notification must not dispatch to the gateway");
  } finally {
    await h.close();
  }
});

test("cancellation: notifications/cancelled aborts an in-flight gateway call and emits no response", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    h.gw.slowHealth = true;
    h.raw(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "forge_health", arguments: {} } }));
    await new Promise((r) => setTimeout(r, 25));
    h.notif("notifications/cancelled", { requestId: 99 });
    assert.ok(await h.noFrame(250), "cancelled request must not emit a late response");
    assert.equal(h.gw.healthAborted, true, "cancellation must reach the gateway signal");
  } finally {
    await h.close();
  }
});

test("gateway failure (API 5xx class) → isError result with message; server keeps serving", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    h.gw.failNext = new Error("upstream 500: boom");
    const r = await h.req("tools/call", { name: "forge_health", arguments: {} });
    assert.ok(r.result && r.result.isError === true, "gateway failure must surface as isError");
    const text = r.result.content[0]!.text as string;
    assert.match(text, /boom/, "error message must be visible to the caller");
    const ping = await h.req("ping");
    assert.equal(ping.error, undefined);
  } finally {
    await h.close();
  }
});

test("oversized frame (> 4 MiB) → no crash; server keeps serving", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.raw("x".repeat(4 * 1024 * 1024 + 16));
    const ping = await h.req("ping");
    assert.equal(ping.error, undefined, "server must keep serving after an oversized frame");
  } finally {
    await h.close();
  }
});

test("frame limit is measured in UTF-8 bytes, not JavaScript characters", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.notif("notifications/initialized", {});
    h.sideFrames();
    h.raw(JSON.stringify("😀".repeat(1_100_000)));
    const ping = await h.req("ping");
    assert.equal(ping.error, undefined, "server must keep serving after a multibyte oversized frame");
    await new Promise((r) => setTimeout(r, 150));
    const parseErr = h.sideFrames().find((f: any) => f?.error?.code === -32700);
    assert.ok(parseErr, "a UTF-8 oversized frame must be rejected as a parse error");
  } finally {
    await h.close();
  }
});

test("non-object JSON request (array) → -32600 invalid request; server keeps serving", async () => {
  const h = makeHarness();
  try {
    await h.req("initialize", {});
    h.sideFrames(); // reset
    h.raw(JSON.stringify([{ jsonrpc: "2.0", id: 99, method: "ping" }]));
    const ping = await h.req("ping");
    assert.equal(ping.error, undefined, "server must keep serving after an invalid request");
    await new Promise((r) => setTimeout(r, 150));
    const side = h.sideFrames();
    const invalidReq = side.find((f: any) => f && f.error && f.error.code === -32600);
    assert.ok(invalidReq, `expected a -32600 invalid-request frame, got ${JSON.stringify(side)}`);
  } finally {
    await h.close();
  }
});
