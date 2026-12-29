# QUACK OS Release Checklist

First public release gate (5N). Evidence must be produced by the run
that claims it — historical numbers are not current evidence.

## December 11 candidate verdict

Release is blocked. The ordinary suite recorded 2,364 passes, eight failures and two skips across 2,374 tests. All 17 serial tests passed. Three of the eight failures passed in focused reruns: the browser workflow with its Windows profile locations, the API contract test after correcting the dispatcher source path, and the governed HTTP mission after moving permission approval into its trusted fixture. Five Windows filesystem tests stopped at symlink creation with EPERM before they could verify enforcement. Two container enforcement checks were skipped because the Docker backend was unavailable or disabled.

The strict build, SDK resolution, planner, CLI mission, storage, provider and Control Room results in the December 10 checkpoints apply to the candidate. The secondary Studio now ships browser-readable modules, uses the serving origin and rendered nine agent cards with an authenticated WebSocket in Edge. The verified scratch tree matched the working source, SDK source, browser assets, packaging inputs, scripts, package manifests and compiler configs at reconciliation.

The npm staging verifier accepted 1,555 files. The final tarball contained 1,539 entries. A fresh installation returned CLI version 1.0.0. The portable ZIP passed its recorded checksum and archive integrity check, and its extracted CLI returned 1.0.0. Both candidates are in release/candidate-2026-12-11.

| Archive | SHA-256 |
| --- | --- |
| quack-os-1.0.0.tgz | b7d68e494881f7cfc732ae53753b2f45f40b22a55533b5791628b23c4096d7e2 |
| quack-os-windows-portable.zip | 2085ec17719077ad5916ab28438c5a6d01d09e6757652fe877ce20f6af116840 |

Next gate: run the five outstanding filesystem checks on a Windows runner permitted to create symbolic links, and verify the two container checks on a supported Docker runner. Run the complete suite against the identified release revision before signing off. This working directory still lacks Git metadata.

## December 10 Control Room checkpoint

The Control Room browser test passed on Edge 158.0.4370.61 with a fresh Playwright profile and disposable QUACK data. It checked authenticated navigation, console mission acceptance, keyboard focus, theme switching, browser console errors and serious or critical axe violations. The first launch failed with a synthetic Windows profile environment. Restoring the Windows profile locations for Edge let the same test run to completion. Next gate: package staging, archive inspection and the release suite.

## December 10 storage and integration checkpoint

The isolated Node test runner passed all 22 tests across storage/sqlite, storage/coordination, storage/task-store and providers/conformance. The fixtures covered SQLite persistence, cross-process lease contention and recovery, stale-writer rejection, task-store recovery and a local provider contract. Live external services were outside this run. Next gate: the Control Room browser and accessibility test.

## December 10 core runtime checkpoint

All 21 platform compiler diagnostics are resolved. The root typecheck, strict scratch build and SDK compiler passed. The SDK resolved @quack/os to the scratch dist/index.js. All three planner regressions passed. The CLI ran init, run and status against a fresh fixture with QUACK_RUN_ENGINE=dag. Task task_mxhzg6x9_iiv83spm completed, and a separate status process reported one task and zero running. Graphify refreshed graph.json after the planner edits. Next gate: local storage and integration fixtures.

## December 9 server authorization checkpoint

The platform API factory and the Control Room CLI server now coexist. Both require credentials by default. The platform WebSocket handshake uses the same credential and origin checks as its HTTP API. The Control Room authenticates a dashboard request before issuing a session cookie. Startup instructions are in [API_SERVER.md](../API_SERVER.md).

Four focused tests passed in the isolated build. Both Control Room submission routes rejected an authenticated request containing a permission list with HTTP 400. The mission list stayed empty. The platform API rejected the same request before calling the runtime, accepted an authenticated WebSocket and refused an anonymous one. The tests also checked origin restrictions and dashboard cookie and CSRF behavior.

The CLI smoke used `node dist/cli.js serve --port 0` with a temporary workspace, data directory and token. Health returned 200. Anonymous dashboard and mission-list requests returned 401. Both returned 200 with valid credentials. The fixture bundle was emitted with `tsc --noCheck`. Static quality checks passed.

The isolated SDK prebuild cleaned its own output and reached the strict compiler. It stopped on 21 diagnostics in five platform files. The SDK compiler, full release suite and packaging are still pending. Resume Q-02 in `src/platform/mission-planner.ts`, then reconcile agent-registry, collaboration, integration-hub and streaming-runtime with their existing contracts. Repeat the strict root build and SDK check before packaging.

Source SHA-256 values for this checkpoint:

- `src/server/index.ts`: 66C89F911BCC0B21FE008813D8E5424893AB57C7037E79ACE3387D4C4503AC04
- `src/server/control-room.ts`: BEB2874FDE39B5EAF50F4313887AD31122CF567EC2F19420B4DDF87D767B7E25
- `src/server/server.test.ts`: 8AF0CF38330F0D51B5DF186E3416B6FF9233606A9A628BA052FFDB9A950E2E7F

## December 9 baseline (superseded by the checkpoint above)

The local QUACK source directory has no Git metadata. The manifest repository reported HEAD 8051397b5ca3eaf94228db87cb09fbfe396b8e51. A source comparison against a separate checkout found 89 changed files, including two incompatible server interfaces. That revision identifies the comparison copy only.

Graphify queried 8,488 nodes. The package executable is dist/cli.js. Its source expects QuackHttpServer, while the local platform CLI imports createApiServer. The local server exports the latter. npm run typecheck exited 1 with missing server exports, invalid configuration fields, budget type mismatches and an unresolved agent variable.

Q-01 remains open. The local HTTP mission handler now passes an empty approvedPermissions array to submitGoal. Source inspection confirmed both execution call sites use the reduced signature. The server still sends wildcard CORS headers and accepts unauthenticated requests. The changed server file has SHA-256 6CD2DAC1BD845A974A23FEEFBBF91BE834011432B7B480B2061161EC99DE63D6.

Q-02 remains open. Reconcile the published CLI server contract with the local platform API while preserving both sets of changes. Then run the typecheck, test the permission boundary through the real server and repeat the release gates below. The checked boxes below record the historical 5N run. This verification produced no release artifact.

## Repository

- [x] Correct default branch (`main`)
- [x] Correct lineage: `main @ 298b6c3` → P0 `b1d7911` → P1-P4 `2861231` → P5 `331239e` → P6 `dc2cf5b` → P7 `d7b9ae2`
- [x] Clean working tree
- [x] No unrelated branch content (single product branch, no master merge)

## Build

- [x] `npm ci` install (clean checkout equivalent: fresh tarball install verified)
- [x] `npm run typecheck` — PASS
- [x] `npm run typecheck:sdk` — PASS
- [x] `npm run lint` (incl. static architectural guards) — PASS
- [x] `npm run build` — PASS

## Tests

- [x] Ordinary suite — 1,496 tests, 0 failures, 0 skipped
- [x] Serial suite (`test:selfmod`) — 17 tests, 0 failures
- [x] Security tests — included in ordinary suite (redaction, fail-closed, forging; see `audit-and-retirement.test.ts`, `model-stream.test.ts`, skills adversarial suites)
- [x] Control Room E2E (`test:e2e`) — PASS (a11y serious/critical + console-error gates; covers Studio surfaces)

## Package

- [x] `npm pack` contents verified — 1,283 files, 1.2 MB, no `.env`/dev artifacts/test files (guards in `scripts/public-release.test.mjs`)
- [x] CLI executable verified from a fresh tarball install (`quack --version`, `help`)
- [x] Install verified (fresh dir, `npm install <tarball>`, 0 vulnerabilities)
- [x] Uninstall: `npm uninstall` removes the package; user data (`~/.quack`) is untouched by uninstall and removable via `quack uninstall --purge-data`

## Product (Studio smoke)

- [x] Control Room (Overview)
- [x] Mission Detail (capabilities, verification, evidence, timeline, View Trace)
- [x] Approval Center (queue decisions, action approvals, improvements)
- [x] Console (mission composer, governed streaming, honest states)
- [x] Trace Center + Trace Detail (repository timelines, filters)
- [x] Evidence (evaluation history + memory/decisions/failures)
- [x] Artifacts (evidence-backed outputs only)
- [x] Audit (governance record, redacted)
- [x] Operations/System (providers, actions, integrations, health)
- [x] Agent Workspace (registry + assignment + eval summaries)

## Security

- [x] No committed secrets (pattern scan: only adversarial test fixtures)
- [x] Authorization enforced server-side (401 unauthorized audit; no anonymous routes)
- [x] No provider credentials exposed (keys never returned; values hidden in doctor output)
- [x] No fake security claims (no sandbox/container/microVM isolation claims; threat model documents the real boundary)

## Documentation

- [x] README (Studio areas updated to P7; honest limitations section)
- [x] Getting started / deployment / API reference (retired desktop surface removed)
- [x] Product docs (PRODUCT_SURFACES, ROADMAP, TRACE_MODEL, OPERATIONS_MODEL)
- [x] QUACK_STUDIO_UI.md updated to the P7 navigation
- [x] Release notes: [RELEASE_NOTES.md](RELEASE_NOTES.md)

## Release evidence

- [x] Local gate green (see Tests)
- [x] Package verified (fresh tarball → install → doctor → init → run mission → trace → status)
- [x] Smoke test verified (CLI §10 + Studio §11 via E2E)
- [x] Release notes prepared
- [ ] CI green on the release commit **(requires pushing the branch / opening the PR — remote `origin` exists; CI workflows verified in-repo)**
- [ ] npm publish executed **(deliberately deferred: publish is an external irreversible action requiring owner approval)**
