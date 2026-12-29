# FORGE Current-State Audit

**Audit date:** 2026-10-19 (Asia/Calcutta)  
**Canonical root:** `D:\quack pro\forge`  
**Scope:** source, tests, architecture/product docs, Git state, and reproducibility surfaces

## Executive summary

FORGE is the canonical product in this workspace. `package.json` identifies the product as FORGE and the repository contains the governed mission runtime, append-only hash-chained journals, capability gate, API/web console, CLI, model routing, MCP client, and an uncommitted MCP server addition. The core runtime and existing test suite are substantial and currently green on this machine.

The first verified blocker is recovery safety: `Engine.resume()` treats a missing `onPostEffectUnknown` callback as approval and also continues when the callback returns `false`. A `proposal.dispatched` record without a matching runtime observation therefore can proceed into mission execution without an explicit operator acknowledgement. This contradicts `docs/recovery.md`, the recovery architecture documents, and the separate `src/mission-engine/recovery.ts` implementation, which fails closed.

The workspace also contains pre-existing, uncommitted MCP server work. It must be preserved and audited separately; it is not treated as baseline-owned code by this audit.

## Repository and Git state

- The workspace root `D:\quack pro` is not itself a Git repository.
- `D:\quack pro\forge` is a Git repository with remote `origin` pointing to the FORGE GitHub repository.
- Branch: `main`, one commit ahead of `origin/main`.
- HEAD at audit start: `00d1f837812d886ea68f46a458771627de4e5a74`.
- Existing working-tree changes before this audit:
  - modified `src/cli/cli.ts` (MCP CLI/server integration),
  - modified `audit/security-2026-10/residual-risk-register.md`,
  - untracked `src/mcp/server.ts`, MCP tests, and platform-parity records.
- No existing user work was discarded or reset.

## Stack and entry points

- Node.js ESM TypeScript project.
- Runtime observed: Node `v26.11.1`; npm `11.20.0`.
- Package manager: npm, with committed `package-lock.json`.
- CLI entry point: `src/cli/cli.ts`, published bin `dist/cli/cli.js`.
- API/web console: `src/api/server.ts` and `src/api/webui.ts`.
- Mission runtime: `src/engine/engine.ts`, `src/capability-host/host.ts`, `src/ledger/`.
- Provider/model runtime: `src/model-router/`, `src/model-runtime/`.
- MCP client: `src/capabilities/mcp.ts` and related registry/client modules.
- MCP server worktree addition: `src/mcp/server.ts`, wired by the uncommitted CLI changes.

## Verified execution path

1. CLI or REST creates a mission through `ForgeApi`.
2. `Engine.openConfiguredMission()` writes mission, criteria, plan, grants, and confirmation records.
3. The model produces a typed proposal.
4. The proposal gate checks the active authority envelope.
5. `CapabilityHost` writes `proposal.dispatched` before the effect and a runtime-authored observation after the effect.
6. Mechanical/adjudicated verification resolves criteria.
7. The engine writes a receipt and `mission.closed`; the journal is durable and hash chained.
8. Recovery classifies interrupted missions from the journal rather than trusting in-memory state.

## Baseline checks

| Check | Result | Evidence |
|---|---|---|
| `npm run typecheck` | PASS | TypeScript source tree checks successfully. |
| `npm run lint` | PASS | Effect-boundary lint reports `PASS`. |
| `npm test` | PASS | 488 tests passed, 0 failed, 0 skipped. |
| `npm run typecheck:tests` | FAIL (baseline) | Existing test/type drift across 48 files; documented in residual-risk register as RR-16 and not a runtime test gate. |
| Build | Not yet run in this audit phase | Must be run after implementation slices. |
| Docker/rebuild contract | GAP | No `Dockerfile`, `.nvmrc`, `Makefile`, or Docker Compose file was found in the canonical repo. |

The failing test typecheck lane is not attributed to this mission until a post-change comparison is made. Its errors include stale test fixtures/types in multi-agent, MCP client, model-runtime, and mission-engine tests.

## Verified blocker

### REC-001 — unsafe post-effect-unknown resume

- **Component:** `src/engine/engine.ts`, `Engine.resume()`.
- **Observed:** For every dispatched proposal without a matching observation, `acknowledged` is initialized to `true`. If a callback exists, its boolean result is stored, but execution proceeds regardless of `false`.
- **Reproduction:** Construct a journal containing `proposal.dispatched` without an observation, create `Engine` without `onPostEffectUnknown` or with a callback returning `false`, call `resume()`, and observe that `executeMission()` is called and the mission can close.
- **Expected:** Missing or negative operator acknowledgement must fail closed and must not call the model or replay execution.
- **Impact:** A possibly completed non-idempotent effect can be duplicated after a crash.
- **Minimal correction:** Keep the interrupted record as `post-effect-unknown`; on missing/negative acknowledgement, close the mission as `failed` with a receipt and return without executing the mission. Preserve the existing explicit-acknowledgement path.
- **Regression coverage:** Recovery tests for missing callback and callback returning `false`, including zero model/effect calls and a failed closure.

## Other verified gaps

- `docs/recovery.md` documents `forge resume <missionId>`, while the implemented CLI command is `forge recovery resume <missionId>`.
- The uncommitted MCP server accepts caller-provided `full-dev`/`custom` authority selections; this is a security blocker if the MCP client is model-influenced rather than operator-trusted. It must be resolved before treating MCP server work as release-ready.
- MCP protocol lifecycle state is not enforced before `initialize`, and `notifications/cancelled` does not cancel in-flight tool work.
- MCP gateway response status handling is inconsistent; some non-2xx responses can be returned as successful tool payloads.
- The repository does not yet satisfy the Buildathon reproducibility contract for pinned runtime metadata, Docker build/run, and one offline `make test`-style command.

## Unknowns and limitations

- No provider credential was read or required for the provider-independent baseline; real provider interoperability remains credential/environment dependent.
- The canonical repo is Windows-tested here. Linux rebuild and Docker execution are not yet verified.
- The web console was not browser-tested during this baseline phase.
- The separate `quack-current-worktree` directory was not treated as canonical because it is not a Git repository and has no FORGE mission runtime entry point comparable to `forge`.

## Post-fix verification

REC-001 was fixed in commit `903ca81` after a test-first regression. The focused
recovery suite passed 4/4, and the post-fix repository checks passed:

- `npm run typecheck`
- `npm run lint`
- `npm run build`
- `npm test` — 488 passed, 0 failed (single-worker mode avoids the Windows process-tree fixture race)

The MCP authority, lifecycle, shutdown, and gateway-status gaps are covered by
the current working tree. Response limits now use UTF-8 byte counts, and known
granted secrets are redacted from MCP result/error observations and artifacts;
the remaining MCP-004 materialization concern is still open. The test
typecheck lane remains a separate baseline failure. The remaining release
blocker is reproducible Linux/Docker verification, which is unavailable in
this Windows environment.
