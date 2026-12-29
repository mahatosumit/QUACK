# Phase 1 (MCP Server) — Baseline

Date: 2026-10-16 · Tree: `00d1f83` (independent audit committed; working tree clean at start)

## State before the build

- **MCP posture: client-only.** `src/mcp/` contained `client.ts`, `types.ts`, registry/manifest code and the audited F-08 regression set (`test/mcp/client*.test.ts`). Forge could *consume* MCP servers (as a governed capability) but could not *be* one. No `forge mcp serve`, no server entry point, no server module.
- **Governance surface already complete.** `ForgeApi` (`src/api/server.ts`) exposes health, missions (create/list/status/records/directive/stop), escalations (list + **human-only** decision endpoint), receipts (+ `POST /receipt/verify`), all loopback-bound with bearer token and F-01/F-02 host/origin allowlists. Everything the v1 tool surface needs already existed as an audited endpoint.
- **Suite baseline:** `npm test` → **466/466 pass, 0 fail** (evidence: `audit/security-2026-10/independent-audit-2026-10-14/verification.md`, node v26.11.1, Windows 11). `typecheck` / `lint` / `build` green at that tree.
- **Known pre-existing defect (not caused by this phase):** `typecheck:tests` lane red from drift — 425 errors / 48 files (RR-16; lane never wired into CI).
- **Fence check (`IMPLEMENTATION-BOUNDARY.md`):** MCP server mode is an explicit BUILD-LATER item, entry condition "pack protocol stable" — met (packs protocol tested in `test/packs/`, MCP client + registry audited per `docs/mcp.md`). This build adds no second lifecycle, no in-process plugin, no AI-OS surface, no network transport — stdio only, over the existing API.

## What "done" means here

A new stdio entry point that lets an external MCP client drive the **existing** governed runtime — with zero new execution paths, zero new ledger writers, and no agent-reachable approval surface.
