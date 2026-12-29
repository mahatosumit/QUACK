# FORGE Engineering Gap Register

Status is evidence-based and provisional. Severity follows the mission brief: P0 is critical security/data-loss/execution-integrity risk; P1 is a major product blocker; P2 is significant reliability/usability risk; P3 is lower-priority improvement.

| ID | Priority | Component/source | Verified issue | Minimal fix / acceptance criteria | Status |
|---|---|---|---|---|---|
| REC-001 | P0 | `src/engine/engine.ts:977-1007` | Missing or negative post-effect-unknown acknowledgement still permitted `executeMission()`. | Fail closed; append `observation.interrupted` with `post-effect-unknown`; close `failed` with a receipt; never call the model/effect path. Regression tests cover missing and false acknowledgement. | FIXED in `903ca81`; 488-test suite green |
| CLI-001 | P2 | `docs/recovery.md:19-28`, `src/cli/cli.ts:330-373` | Recovery CLI documentation used `forge resume`, but implementation uses `forge recovery resume`. | Align docs and help; acceptance is a documented command that runs against the actual CLI. | FIXED in current working tree |
| MCP-001 | P0* | `src/mcp/server.ts:55-63`, `src/cli/cli.ts:860-888` | MCP caller could select `full-dev`/`custom` authority before a human approval boundary. | MCP schema and CLI gateway now accept only `read-only`/`safe-dev`; protocol regression proves broad authority never reaches the gateway. `*P0 only under model-influenced caller threat model.` | FIXED in current working tree; focused and full suites pass |
| MCP-002 | P1 | `src/mcp/server.ts:109-365` | Tools could be called before MCP initialization; cancellation notifications were ignored. | Lifecycle state now requires initialization and ready notification; cancellation aborts the gateway signal and suppresses a late result. Protocol regression covers both. | FIXED in current working tree |
| MCP-003 | P1 | `src/cli/cli.ts:864-920` | Gateway could return non-2xx health/list/escalation/verification responses as successful tool payloads. | Gateway reads now apply `expectApiOk`; e2e covers a missing mission escalation lookup. | FIXED in current working tree |
| MCP-004 | P2 | `src/mcp/server.ts`, `src/capabilities/mcp.ts` | Response text was bounded after serialization, which can materialize large payloads before truncation. | UTF-8 byte limits are now enforced at the protocol and capability-result boundaries, with multibyte regression coverage. True streaming/bounded serialization and paginated mission-record retrieval remain follow-up work. | PARTIAL — byte bounds fixed; materialization remains |
| SEC-001 | P1 | `src/capabilities/mcp.ts`, ledger/API log surfaces | MCP tool and gateway error text could reach inline observation fields without the artifact redaction path. | Known granted secrets are now redacted from result text, tool errors, thrown gateway/protocol errors, inline observations, and captured artifacts; secret-bearing tool-error regression coverage passes. Generic sensitive-error classification remains follow-up hardening. | FIXED for granted secrets; follow-up hardening remains |
| REL-001 | P1 | `src/api/server.ts:145-148,1061-1105` | Stop/EOF paths could close or tear down the API without aborting active engine tasks. | Active tasks now retain completion promises; stop/close abort and await them, and engine cancellation closes missions as blocked. Slow-model stop regression passes. | FIXED in current working tree |
| BUILD-001 | P1 | Repository root | The Buildathon reproducibility contract was missing pinned runtime metadata, Dockerfile, and a single test target. | `.nvmrc`, `Dockerfile`, `.dockerignore`, `Makefile`, Node 24 engine pin, Docker host binding, and serial `npm test` are now present. Clean Linux/Docker build and `make test` remain unverified because this host has no `make` or running Docker daemon. | PARTIAL — environment blocker |
| TYPE-001 | P2 | `tsconfig.test.json` and 48 test files | `npm run typecheck:tests` fails with the pre-existing RR-16 census while runtime tests pass. | Repair or explicitly bound the stale test type lane, then wire it into CI only once green. | OPEN / baseline |

## Ordering

1. REC-001 (execution integrity).
2. MCP-001 through MCP-003, REL-001, and the byte-bounded portion of MCP-004.
3. BUILD-001 (reproducibility contract).
4. CLI-001 and TYPE-001 as bounded follow-up slices; continue SEC-001 hardening for unrecognized sensitive error content.
