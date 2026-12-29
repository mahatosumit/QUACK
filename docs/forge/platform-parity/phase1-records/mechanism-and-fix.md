# Phase 1 (MCP Server) — Mechanism

Date: 2026-10-16

## What was built

| File | Role |
|---|---|
| `src/mcp/server.ts` (new) | `ForgeMcpServer` — line-delimited JSON-RPC 2.0 protocol engine + tool dispatch. **Pure module**: zero effect seams (no `fetch`/`node:http`/`child_process`), all I/O through injected streams, all tool dispatch through the injected `McpApiGateway`. Protocol version `2024-11-05` (matches the client). |
| `src/cli/cli.ts` (modified) | `forge mcp serve`: boots `ForgeApi` in-process (ephemeral loopback port + bearer token — the `forge run` pattern), implements `McpApiGateway` over `apiCall`, runs the stdio loop. stdin EOF → `api.close()` → exit 0. Diagnostics on stderr only. |
| `test/mcp/server-protocol.test.ts` (new) | 12 tests: handshake, exact 9-tool surface + "no escalation-decision tool" assertion, dispatch, missionId domain rejection (no gateway call), schema-failure → `isError`, unknown tool → JSON-RPC error, `-32700`/`-32600`/`-32601` paths, notification semantics, gateway-failure → `isError`, oversized frame, server keeps serving after every failure. |
| `test/mcp/server-e2e.test.ts` (new) | 2 tests spawning the real CLI in hermetic temp workspaces: empty-config boot + clean mission-start error + EOF exit 0; and the governed mission end-to-end (independent `verifyChainLines` oracle over the raw `journal.jsonl`, receipt `verified:true`, mock-served proof, malformed-frame survival). |
| `docs/platform-parity/phase1-mcp-server.md` | Scope doc (updated to IMPLEMENTED). |

## Key decisions (and why)

1. **Gateway injection, not imports.** Lint SEAM_RULES forbid `fetch` in `src/mcp/`, and the governance boundary forbids the mcp module importing ledger/engine code. The CLI (an allowed loopback-fetch seam) implements the 9-method `McpApiGateway` over the existing audited API. The protocol module is unit-testable with a fake gateway and carries no network code.
2. **Fail-fast provider pre-check in `createMission`.** `POST /missions` returns 201 *before* the first model call (the model call runs in `executeMission`, async). Without the pre-check, an unconfigured `forge_mission_start` would return a mission id that fails a moment later — misleading to an agent. The CLI gateway now mirrors `resolveModelForMission`'s usability rule (active provider's key env var set, or loopback base URL) and returns a clean `isError` **before** the POST — no mission is opened.
3. **Idempotent stop.** API 409 "mission is already closed" → `{ alreadyClosed: true }`. An agent that re-issues stop after a race must not read a failure.
4. **Escalation decisions stay off the surface.** `tools/list` is asserted to contain no approval/decision/grant tool (protocol test). Approvals remain on the human-operated surfaces (web console, `forge approve`).
5. **Hermetic e2e by construction.** The child env is scrubbed of every `*_KEY`/`*_API_KEY` variable — discovered mid-implementation because the host's real `NVIDIA_API_KEY` (a default seeded provider) was letting the "no provider" test open a *real* mission against a *real* API. The only usable provider is the in-test loopback mock (dummy key re-added after the scrub), and the test asserts the mock provably served the model calls.
6. **Two platform quirks found and handled in the test clients (not the server):**
   - In-process `PassThrough` pipes deliver the request→response chain **synchronously inside `write()`** — the protocol test client registers its response waiter *before* writing.
   - Windows/Node 26: after a `stdio:["pipe",...]` spawn, the parent's own stdout/stderr pipe handles end up ref'd → the test process hangs forever after the child exits. The e2e client re-unrefs them in its exit handler. (The server is unaffected — this is a test-harness concern.)
7. **Timeout semantics (documented limitation).** Per-tool-call 60 s timeout returns a timeout tool error; the underlying loopback fetch is not aborted (it cannot outlive the process; loopback latency makes this unreachable in practice).

## What this is NOT

- Not a new execution path: every world-affecting op still goes `ForgeApi → Engine → proposal channel → gate → capability host`.
- Not a remote surface: stdio only; the internal API stays loopback + bearer.
- Not a config surface: no provider/credential/config tools.
