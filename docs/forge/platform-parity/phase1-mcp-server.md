# Platform Parity — Phase 1: MCP Server Mode

Date: 2026-10-16 · Status: **IMPLEMENTED** (records in `phase1-records/`) · Phase: platform-parity (4 phases: 1 MCP server, 2 credential pools, 3 GitHub Action surface, 4 governed browser)

## 1. Objective

Forge exposes itself as a **Model Context Protocol server** over stdio JSON-RPC 2.0, so any MCP client (Claude Code, VS Code, other agents) can start governed missions, inspect the ledger, read receipts, and observe pending escalations — without weakening the substrate: the server is a thin remote-control view over the existing, security-audited API surface. Never a new execution path.

Entry condition (from `architecture/IMPLEMENTATION-BOUNDARY.md` "BUILD LATER"): *MCP server mode (forge as MCP) — pack protocol stable*. Met: packs protocol exists and is tested (`test/packs/`), MCP client + registry exist and are audited (`docs/mcp.md`, F-08 regression set).

## 2. Scope

**In scope (v1 tool surface — 9 tools):**

| Tool | Maps to (existing loopback API) | Kind |
|---|---|---|
| `forge_health` | `GET /health` | read |
| `forge_mission_start` | `POST /missions` | start (mission still passes Engine → proposal channel → gate; MCP may select only `read-only` or `safe-dev`) |
| `forge_mission_list` | `GET /missions` | read |
| `forge_mission_status` | `GET /missions/:id` (+ pending escalations) | read |
| `forge_mission_log` | `GET /missions/:id/records` | read |
| `forge_mission_directive` | `POST /missions/:id/directive` | steer (user-authored instruction — same surface as web console) |
| `forge_mission_stop` | `POST /missions/:id/stop` | close-as-blocked (same surface as web console) |
| `forge_escalations_list` | `GET /missions/:id/escalations` | read |
| `forge_receipt_get` | `GET /missions/:id/receipt` + `POST /missions/:id/receipt/verify` | read + cryptographic verification |

Protocol: `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, `ping`. Line-delimited JSON-RPC 2.0 over stdio (mirrors the existing client's framing, `src/mcp/client.ts`). Tool operations are rejected with `-32002` until the initialization handshake is complete; `notifications/cancelled` aborts the in-flight gateway signal and suppresses a late response.

**Explicitly out of scope (v1):**
- **No escalation-decision tool.** Approvals stay on the human-operated surfaces (web console, `forge approve`). An MCP client is agent-driven by definition; giving it the ability to resolve escalation waiters would let a model-influenced caller expand its own authority — a violation of invariant #1 (model-writable authority is forbidden, `architecture/THESIS.md`).
- **No config/credential/provider tools via MCP.** Config tampering is an operator action; the tool surface is mission/ledger/receipt/health only.
- No resources/prompts capabilities (tools only). No SSE/HTTP transport (stdio only, like the client).

## 3. Interfaces

- `src/mcp/server.ts` — `ForgeMcpServer`: stdio protocol engine + tool dispatch. **Zero effect seams**: no `fetch`, no `node:http`, no `child_process` (enforced by `scripts/lint-core.mjs` SEAM_RULES — `fetch` is only allowed in `capabilities/(http|web|safe-http)`, `model-router/`, `api/`, `cli/`; the mcp module may not grow a network seam).
- Tool dispatch goes through an injected `McpApiGateway` (typed interface mirroring the loopback API subset above). The CLI (`cli/` — an allowed loopback-fetch seam) implements it over the existing in-process `ForgeApi` (ephemeral loopback port + bearer token, exactly the `forge run` pattern). Ports-and-adapters: the mcp module is unit-testable with a fake gateway and carries no network code.
- CLI: `forge mcp serve` — boots `ForgeApi` in-process (port 0), runs the MCP stdio loop, writes diagnostics to **stderr only** (stdout is the JSON-RPC channel). stdin EOF → `api.close()` + clean exit (no orphan listener; whole-tree discipline from GATE B / independent audit).
- Model resolution is **lazy**: the server starts with no provider configured (inspection/health tools work). `forge_mission_start` runs a **fail-fast pre-check** in the CLI gateway (the provider the runtime would resolve must have its key env var set or a loopback base URL, mirroring `resolveModelForMission`'s usability rule): not usable → clean `isError` tool error **before** `POST /missions`, so no mission is opened; usable → the mission runs and a later model failure is a real, ledger-visible mission error.
- `forge_mission_stop` is **idempotent**: a 409 "already closed" from the API is returned to the agent as `{ alreadyClosed: true }` (an agent re-issuing stop after a race must not see a failure).
- `serverInfo`: `{ name: "forge", version: <package version> }`; `protocolVersion: "2024-11-05"` (matches the client).

## 4. Invariants

1. **No new execution path.** Every world-affecting operation reaches the world through `ForgeApi → Engine → proposal channel → gate → capability host`. The mcp module imports no ledger/engine/capability/gate code.
2. **Approvals are human-operated.** No tool can resolve an escalation waiter.
3. **Malformed input never crashes the host** (mirror of the MCP client's charter): non-JSON line → `-32700`; invalid request → `-32600`; unknown method (with id) → `-32601`; unknown tool → error; invalid arguments → `isError` result (model-correctable); oversized frame (> 4 MiB) → parse error; the server continues serving after every failure.
4. **Inputs are untrusted** (model-influenced): every argument is zod-validated before dispatch; `missionId` must match `^mis_[0-9A-HJKMNP-TV-Z]{26}$` (ULID domain, `src/contracts/base.ts`) and is URL-encoded on dispatch (defense in depth against API routing tricks); intent bounded to 8000 chars (API contract).
5. **No secrets cross the boundary.** Tool surface excludes credentials/config endpoints; API responses already mask keys (`maskKey`).
6. **stdout discipline:** only JSON-RPC frames on stdout; all logs/diagnostics on stderr.
7. **Bounded output:** tool results truncated (1 MiB text cap per tool response) before framing.
8. **Operator-owned authority:** MCP callers cannot select `full-dev` or `custom` authority. Wider envelopes remain available only through human-operated CLI/web surfaces.

## 5. Threat model (delta)

| Threat | Vector | Mitigation |
|---|---|---|
| Prompt-influenced argument injection | MCP client (agent) sends crafted tool args | zod schemas; missionId shape+encode; no path/URL args beyond missionId+text |
| Agent self-approval | agent resolves its own escalation | **no decision tool exposed** (invariant 2); decisions remain on human surfaces |
| Config tampering | agent re-points providers/credentials | no config tools in surface |
| Local network exposure | MCP server binding a port | none — stdio only; internal API stays loopback + bearer + F-01/F-02 (Host/Origin allowlists) intact |
| Resource exhaustion | huge frames / slow calls | 4 MiB frame cap; per-call timeout (60 s) → timeout tool error (the underlying loopback request is not aborted — it cannot outlive the process; documented limitation); 1 MiB response cap |
| Ledger tampering via MCP | writing records through the server | server never writes the ledger directly; only API-mediated, Engine-authored records |

## 6. Acceptance criteria

- **A1** `forge mcp serve` boots with an empty `.forge` (no provider) and completes the MCP handshake; `forge_health` returns runtime healthy. (spawned-CLI e2e)
- **A2** With a loopback mock OpenAI-compatible provider: `forge_mission_start` returns a `mis_…` id; the journal exists on disk with a **valid hash chain verified independently** (`verifyChain` over the raw `journal.jsonl` — independent oracle, not the tool's own claim); `forge_mission_status`/`forge_mission_log` reflect it; after closure, `forge_receipt_get` returns the receipt with `verified: true`.
- **A3** Protocol robustness: malformed JSON line, invalid request, unknown method, unknown tool, invalid arguments, missionId path-traversal attempt, oversized frame — each produces the specified JSON-RPC error/`isError` result **and the server still answers a subsequent `forge_health`**.
- **A4** `tools/list` contains exactly the 9 v1 tools and **no tool that decides escalations** (asserted against the protocol response).
- **A5** stdin EOF → process exits 0 with the loopback API closed (no lingering listener/port).
- **A6** No usable provider configured + `forge_mission_start` → clean tool error from the fail-fast pre-check (no crash, **no mission opened**).
- **A7** Lint (effect boundaries), `typecheck`, `build`, full `npm test` green on the exact tree.
- **A8** `forge_mission_start` rejects `full-dev` and `custom` authority at the MCP boundary without invoking the gateway; only `read-only` and `safe-dev` are accepted.
- **A9** Tool operations before initialization are rejected; a cancelled in-flight call aborts its gateway signal and emits no late response.

## 7. Regression tests (behavioral, executed interfaces)

- `test/mcp/server-protocol.test.ts` — in-process `ForgeMcpServer` over real stdio pipes with a fake gateway: A3 + A4 + handshake + notification semantics.
- `test/mcp/server-e2e.test.ts` — spawns the real CLI (`node --import tsx src/cli/cli.ts mcp serve`, hermetic temp workspace cwd): A1, A2, A5, A6 + journal chain oracle. **Hermetic by construction:** the child's env is scrubbed of every `*_KEY`/`*_API_KEY` variable so a test can never reach a real model API; the only usable provider is the in-test loopback mock (dummy key re-added after the scrub), and the test asserts the mock provably served the model calls.
- Environment notes (discovered during implementation, recorded in `phase1-records/verification.md`): with in-process `PassThrough` pipes the JSON-RPC request→response chain can execute **synchronously inside `write()`**, so the protocol test client registers its response waiter before writing; and on Windows/Node 26 a `stdio:["pipe",...]` spawn leaves the parent's own stdout/stderr pipe handles ref'd, so the e2e client re-unrefs them after the child exits (without this the test process hangs forever).

## 8. Non-goals / risks

- Not a general-purpose remote: no remote transport, no auth for the MCP channel itself (trust domain = the operator who configured the client; same as every stdio MCP server).
- Mission execution duration: `forge_mission_start` returns immediately (mission runs in-process in the `forge mcp serve` process). If the client disconnects (stdin EOF), the in-flight mission is aborted cleanly and the ledger records the interruption (recovery-classified, resumable) — no silent post-effect-unknown: the abort path is the same signal-driven one the API already uses.
- Residual (register): MCP client identity is not recorded in the ledger (single local principal, v1 threat model — same class as RR-06).
