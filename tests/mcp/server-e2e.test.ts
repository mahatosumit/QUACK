// MCP SERVER end-to-end (Phase 1, platform-parity).
// Spawns the REAL CLI (`forge mcp serve`) over stdio in a hermetic temp
// workspace (its own .forge, its own data dir, scrubbed env) and asserts
// observable behavior through the protocol:
//  - boots with an EMPTY config (no usable provider) — inspection works,
//    mission start fails cleanly as a tool error, process exits 0 on stdin EOF
//  - with a loopback mock OpenAI-compatible provider: a mission actually
//    runs through the governed engine (the mock provably served the model
//    calls), its journal exists on disk with a hash chain verified
//    INDEPENDENTLY (verifyChainLines over the raw journal.jsonl — not the
//    tool's own claim), and the receipt reports verified:true
//  - malformed frames mid-session never crash the server
//
// HERMETICITY: the child's env is scrubbed of every *_KEY / *_API_KEY var so
// a test can never reach a real model API. The only usable provider is the
// in-test loopback mock (given a dummy key via extraEnv, re-added after the
// scrub).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyChainLines } from "../../src/codec/hashChain.js";
import { ConfigStore } from "../../src/config/store.js";
import { MissionClosureSchema } from "../../src/contracts/receipt.js";

const FORGE_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLI = join(FORGE_ROOT, "src/cli/cli.ts");
const TSX_LOADER = join(FORGE_ROOT, "node_modules/tsx/dist/loader.mjs");

// ---------------------------------------------------------------------------
// stdio JSON-RPC client (line framing, id-matched responses)
// ---------------------------------------------------------------------------
class StdioRpcClient {
  private child: ChildProcessWithoutNullStreams;
  private buf = "";
  private pending = new Map<string | number, { res: (f: any) => void; rej: (e: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  stderrTail = "";
  private exitCode: number | null = null;

  static spawn(cwd: string, extraEnv: Record<string, string> = {}): StdioRpcClient {
    // HERMETIC: strip any real provider API keys from the environment so a
    // test can never reach a real model API. A mission must either fail
    // cleanly (no usable provider) or use the in-test loopback mock.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (/_API_KEY$|_KEY$/.test(k)) continue;
      env[k] = v;
    }
    const child = spawn(process.execPath, ["--import", pathToFileURL(TSX_LOADER).href, CLI, "mcp", "serve"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, ...extraEnv },
      windowsHide: true,
    });
    return new StdioRpcClient(child);
  }

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.on("data", (c: Buffer) => {
      this.buf += c.toString("utf8");
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let f: any;
        try { f = JSON.parse(line); } catch { continue; } // diagnostics must never appear on stdout
        const id = f && typeof f === "object" && !Array.isArray(f) ? (f as any).id : undefined;
        if (id !== undefined) {
          const w = this.pending.get(id);
          if (w) {
            this.pending.delete(id);
            clearTimeout(w.timer);
            w.res(f);
          }
        }
      }
    });
    child.stderr.on("data", (c: Buffer) => {
      this.stderrTail = (this.stderrTail + c.toString("utf8")).slice(-8000);
    });
  }

  req(method: string, params?: unknown, timeoutMs = 30_000): Promise<any> {
    const id = this.nextId++;
    // Register the waiter BEFORE writing (consistent with the protocol harness).
    let resFn: (f: any) => void = () => {};
    let rejFn: (e: Error) => void = () => {};
    const framePromise = new Promise<any>((res, rej) => { resFn = res; rejFn = rej; });
    const timer = setTimeout(() => {
      this.pending.delete(id);
      rejFn(new Error(`no MCP response for ${method} within ${timeoutMs}ms. stderr: ${this.stderrTail.slice(-2000)}`));
    }, timeoutMs);
    this.pending.set(id, { res: (f: any) => { resFn(f); }, rej: rejFn, timer });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n");
    return framePromise;
  }

  raw(line: string): void {
    this.child.stdin.write(line + "\n");
  }

  /** send a notification (no id, no response expected — no timer kept alive) */
  notif(method: string, params?: unknown): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  call(name: string, args: Record<string, unknown> = {}): Promise<{ content: Array<{ text?: string }>; isError?: boolean }> {
    return this.req("tools/call", { name, arguments: args }).then((f) => {
      if (f.error) throw new Error(`tools/call ${name} → JSON-RPC error ${f.error.code}: ${f.error.message}`);
      return f.result;
    });
  }

  callText(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean }> {
    return this.call(name, args).then((r) => ({ text: (r.content[0]!.text ?? "") as string, isError: r.isError }));
  }

  close(): Promise<number> {
    if (this.exitCode !== null) return Promise.resolve(this.exitCode);
    try { this.child.stdin.end(); } catch { /* already closed */ }
    return new Promise((res) => {
      const timer = setTimeout(() => {
        this.exitCode = -1;
        try { this.child.kill("SIGKILL"); } catch { /* gone */ }
        res(-1);
      }, 10_000);
      this.child.on("exit", (code) => {
        clearTimeout(timer);
        this.exitCode = code ?? -1;
        try { this.child.stdout.destroy(); } catch { /* gone */ }
        try { this.child.stderr.destroy(); } catch { /* gone */ }
        // Windows/piped-stdio quirk (observed on Node 26): after a
        // stdio:["pipe",...] spawn, the PARENT's own stdout/stderr pipe
        // handles end up ref'd, so the test process would hang forever
        // after the child exits. Re-unref so the suite can exit.
        try { (process.stdout as { unref?: () => void }).unref?.(); } catch { /* tty */ }
        try { (process.stderr as { unref?: () => void }).unref?.(); } catch { /* tty */ }
        res(code ?? -1);
      });
    });
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function tmpWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "forge-mcp-e2e-"));
}

function startMockOpenAI(): Promise<{ server: Server; port: number; requests: () => number }> {
  let count = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (c) => { body += c.toString("utf8"); void body; });
    req.on("end", () => {
      count++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const decision = JSON.stringify({ analysis: "nothing to do; goal already met", decisionType: "complete_task" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: decision } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolveP) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveP({ server, port: typeof addr === "object" && addr ? addr.port : 0, requests: () => count });
    });
  });
}

async function waitUntil(cond: () => boolean, timeoutMs: number, stepMs = 150): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return cond();
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

test("MCP server: boots with empty config, health works, mission start fails cleanly, EOF exits 0", async () => {
  const ws = tmpWorkspace();
  const c = StdioRpcClient.spawn(ws);
  try {
    const init = await c.req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
    assert.equal(init.error, undefined, `initialize failed: ${JSON.stringify(init.error)}; stderr: ${c.stderrTail.slice(-1500)}`);
    assert.equal(init.result.serverInfo.name, "forge");
    c.notif("notifications/initialized", {});

    const health = await c.callText("forge_health");
    assert.equal(health.isError, undefined, `health failed: ${health.text}`);
    const hp = JSON.parse(health.text);
    assert.equal(hp.runtime, "healthy");

    const missingEscalations = await c.callText("forge_escalations_list", { missionId: "mis_01ARZ3NDEK8VFWPQ2SJH7X9YRC" });
    assert.equal(missingEscalations.isError, true, "a non-2xx escalation lookup must be an MCP tool error");

    // no usable provider configured → mission start must fail as a clean
    // tool error (fail-fast pre-check), never a crash; the server keeps
    // serving afterwards
    const start = await c.callText("forge_mission_start", { intent: "do a thing" });
    assert.equal(start.isError, true, `mission start without a usable provider must be a tool error, got: ${start.text}`);
    assert.match(start.text, /not usable/, "error must explain the provider problem");

    const h2 = await c.callText("forge_health");
    assert.equal(h2.isError, undefined, "server must keep serving after a failed mission start");

    const code = await c.close(); // stdin EOF
    assert.equal(code, 0, `expected clean exit 0 on EOF (stderr: ${c.stderrTail.slice(-1500)})`);
  } finally {
    // always reap the child (a failed test must not leak the server process)
    await c.close().catch(() => -1);
    rmSync(ws, { recursive: true, force: true });
  }
});

test("MCP server: governed mission e2e — start → verified journal chain on disk → receipt verified:true", async () => {
  const ws = tmpWorkspace();
  const mock = await startMockOpenAI();
  // the dummy key is re-added AFTER the scrub (extraEnv wins): it names the
  // loopback mock's credential, so the model calls can only reach the mock
  const c = StdioRpcClient.spawn(ws, { FORGE_MCP_E2E_KEY: "loopback-test-key" });
  try {
    // hermetic .forge with a loopback mock provider
    const store = new ConfigStore(join(ws, ".forge"));
    store.addOrUpdateProvider({
      id: "loopback",
      name: "Loopback Mock",
      kind: "openai-compatible",
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      apiKeyEnvVar: "FORGE_MCP_E2E_KEY",
      model: "test-model",
      availableModels: ["test-model"],
      enabled: true,
      isDefault: true,
    });
    // make the loopback provider THE active one, so the mission's model
    // calls go to the mock — never to a real provider
    assert.ok(store.setDefaultProvider("loopback"), "loopback provider must become active");

    const init = await c.req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
    assert.equal(init.error, undefined, `initialize failed: ${JSON.stringify(init.error)}; stderr: ${c.stderrTail.slice(-1500)}`);
    c.notif("notifications/initialized", {});

    const start = await c.callText("forge_mission_start", { intent: "Confirm the mission pipeline works end to end" });
    assert.equal(start.isError, undefined, `mission start failed: ${start.text} | stderr: ${c.stderrTail.slice(-1500)}`);
    const { missionId } = JSON.parse(start.text) as { missionId: string };
    assert.match(missionId, /^mis_[0-9A-HJKMNP-TV-Z]{26}$/, "missionId must be in the mis_ ULID domain");

    // the journal must exist on disk (a real governed mission, not an API
    // echo); wait for at least 2 records so the first read isn't a 1-line race
    const journal = join(ws, ".forge/data/missions", missionId, "journal.jsonl");
    const journalLines = () => (existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n").filter(Boolean) : []);
    const hasJournal = await waitUntil(() => journalLines().length >= 2, 15_000);
    assert.ok(hasJournal, `journal.jsonl with >=2 records must appear at ${journal} (data dir rooted in the workspace .forge)`);

    // independent oracle: the raw journal's hash chain verifies WITHOUT any
    // tool involvement (the tool's own verified flag is a claim; this is proof)
    const lines = journalLines();
    assert.ok(lines.length >= 2, "journal must contain more than the open record");
    const chain = verifyChainLines(lines);
    assert.ok(chain.ok, `independent chain verification failed: ${JSON.stringify(chain)}`);

    // mission progress is observable through the tools
    const status = await c.callText("forge_mission_status", { missionId });
    assert.equal(status.isError, undefined, `status failed: ${status.text}`);
    const sp = JSON.parse(status.text);
    assert.equal(sp.missionId, missionId);

    // let the mock-model mission run to closure; if it is still open, stop it
    // (stop is a governed close-as-blocked — same surface as the web console;
    // the gateway treats an already-closed 409 as an idempotent success)
    const closedByItself = await waitUntil(() => {
      const last = journalLines().at(-1);
      try { return (JSON.parse(last!) as { kind?: string }).kind === "mission.closed"; } catch { return false; }
    }, 25_000);
    if (!closedByItself) {
      const stop = await c.callText("forge_mission_stop", { missionId });
      assert.equal(stop.isError, undefined, `stop failed: ${stop.text}`);
    }
    // after closure the journal chain must STILL verify (append-only integrity)
    const chain2 = verifyChainLines(journalLines());
    assert.ok(chain2.ok, `chain must still verify after closure: ${JSON.stringify(chain2)}`);

    // hermeticity proof: the mock actually served the model calls, so no
    // real provider API was touched
    assert.ok(mock.requests() >= 1, `the loopback mock must have served model calls (got ${mock.requests()})`);

    const receipt = await c.callText("forge_receipt_get", { missionId });
    assert.equal(receipt.isError, undefined, `receipt failed: ${receipt.text}`);
    const rp = JSON.parse(receipt.text);
    assert.equal(rp.verified, true, `receipt must report verified:true (independent chain check), got ${JSON.stringify(rp)}`);
    assert.ok(MissionClosureSchema.safeParse(rp.closure).success, `closure must be a real MissionClosure, got ${rp.closure}`);

    // mid-session robustness: a malformed frame must not kill the server
    c.raw("garbage {{{ not json");
    const h2 = await c.callText("forge_health");
    assert.equal(h2.isError, undefined, "server must survive a malformed frame mid-session");

    const code = await c.close();
    assert.equal(code, 0, `expected clean exit 0 on EOF (stderr: ${c.stderrTail.slice(-1500)})`);
  } finally {
    // always reap the child (a failed test must not leak the server process)
    await c.close().catch(() => -1);
    mock.server.close();
    (mock.server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    rmSync(ws, { recursive: true, force: true });
  }
});
