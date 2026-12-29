# Phase 1 (MCP Server) — Verification

Date: 2026-10-16 · Environment: Windows 11, node v26.11.1, local run (exact tree: uncommitted Phase 1 changes on top of `00d1f83`)

## Commands (all on the exact final tree) and results

| Command | Result |
|---|---|
| `npx tsc --noEmit` (src) | exit 0, no errors |
| `npm run lint` | `lint: PASS (effect seams confined to designated modules; no dynamic imports; no forbidden deps)` — the new `src/mcp/server.ts` is seam-free under SEAM_RULES |
| `npm run build` | exit 0 |
| `node --import tsx --test test/mcp/server-protocol.test.ts test/mcp/server-e2e.test.ts` | **14/14 pass, 0 fail** (12 protocol + 2 spawned-CLI e2e) |
| `npm test` (full suite) | **480/480 pass, 0 fail, 0 cancelled** (466 baseline + 14 new) |
| `npx tsc --noEmit -p tsconfig.test.json` scoped | `test/mcp/server-protocol.test.ts` + `test/mcp/server-e2e.test.ts`: **0 errors** (RR-16 pre-existing drift in other files untouched) |

## Acceptance criteria coverage (scope doc §6)

| AC | Evidence |
|---|---|
| A1 boot with empty `.forge`, handshake, health | e2e test 1 (`initialize` → serverInfo `forge`, `forge_health` → `runtime: healthy`) |
| A2 loopback mock mission, journal + independent chain oracle, receipt `verified:true` | e2e test 2: `verifyChainLines` over the raw `journal.jsonl` (pre- AND post-closure), receipt `verified:true`, closure in `MissionClosureSchema` (observed `completed-unverified` — the honest tier for a mock `complete_task` that cannot satisfy standard criteria), mock request counter ≥ 1 |
| A3 malformed-input robustness, server keeps serving | 9 protocol tests (parse error, invalid request, unknown method, unknown tool, invalid args, missionId domain rejection, oversized frame, gateway failure, non-object request) each followed by a successful `ping`/`forge_health` |
| A4 exactly 9 tools, no escalation-decision tool | protocol test: `tools/list` name set compared by deep-equal + regex sweep for `approv|decid|grant` |
| A5 stdin EOF → exit 0, API closed | both e2e tests assert exit code 0 on EOF; `api.close()` before return |
| A6 no usable provider → clean tool error, no mission opened | e2e test 1: `forge_mission_start` → `isError: true` with "not usable" message (fail-fast pre-check, before `POST /missions`); server keeps serving |
| A7 gates green on exact tree | table above |

## What this proves (and what it does not)

- **Proves:** the protocol engine is spec-conformant and failure-tolerant (all malformed-input paths observed at the frame level, not by code reading); the real CLI end-to-end path (spawn → stdio JSON-RPC → loopback API → Engine → journal on disk) works with a genuine, independently chain-verified governed mission; the tool surface cannot resolve escalations; the e2e cannot reach a real model API (env scrub + mock-served assert).
- **Does not prove / PENDING:** CI evidence for this tree is not yet attached (local Windows run only). The e2e spawns `tsx`-interpreted source, so CI needs the dev toolchain (same lane the existing suite already uses via `npm test`). No cross-OS run has been observed for the new stdio-spawn path.
- **Known limitation (explicit):** the per-call timeout does not abort the in-flight loopback request (documented in the scope doc threat table; unreachable in practice on loopback).
