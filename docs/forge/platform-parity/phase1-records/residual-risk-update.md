# Phase 1 (MCP Server) — Residual Risk Update

Date: 2026-10-16 · Register: `audit/security-2026-10/residual-risk-register.md`

## Rows added

- **RR-17 — MCP client identity is not recorded in the ledger.** Tool calls driven through `forge mcp serve` are not attributed to the configuring client/agent in journal records. Class: design limitation (v1 single-local-principal, same class as RR-06). Mitigating context: every *effect* is still Engine-authored and grant-checked; the client can steer (directive/stop) but never approve. Revisit with multi-principal / remote-MCP support (out of v1 scope by fence).
- **RR-18 — Per-tool-call timeout (60 s) does not abort the in-flight loopback request.** The tool returns a timeout error; the underlying fetch to the in-process API continues until it settles. Class: hardening (low). Loopback-only surface makes a hang effectively unreachable; no network exposure. Revisit if the gateway ever grows non-loopback transports.

## Rows checked, no change

- **RR-01..RR-16:** no interaction. This phase adds no journal-signing surface, no pack runtime, no container path, no session-token handling (`forge mcp serve` writes **no** `session.json` — the MCP server is not the interactive session; the RR-06 token-persistence concern does not apply to it).
- **RR-16 (typecheck:tests drift):** the two new test files are clean under `tsconfig.test.json` (scoped check, 0 errors). Register count remains 425/48 files — untouched by this phase.

## Behavior notes (recorded, not register rows)

- **Windows/Node 26 stdio quirk:** a `stdio:["pipe",...]` spawn leaves the *parent's* own stdout/stderr pipe handles ref'd → the test process hangs after the child exits unless re-unref'd (handled in the e2e client). Not a product path: the MCP *client* (`src/mcp/client.ts`) always ends via `close()`, which kills the whole tree (GATE B fix, `00d1f83`), so process lifetime is bounded there by construction.
- **Synchronous stdio chains:** in-process `PassThrough` pipes can deliver the full request→response chain inside a single `write()`; test clients must register response waiters before writing (handled in the protocol harness).
