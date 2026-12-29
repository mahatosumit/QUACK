# FORGE Workbench v1 — design for approval

Date: 2026-10-19

Status: proposed implementation scope; product direction approved, detailed
design awaiting approval. This document does not describe implemented features.

## Intent

Turn FORGE from an engineering control plane into a task-centred workbench.
People describe an outcome, supply relevant workspace material, review the
permissions, and receive usable work with visible evidence and limitations.

The first users are independent professionals and small teams who already work
with local documents or repositories. Broader consumer accessibility is a later
goal, not a claim that this first release solves every audience's needs.

## Existing foundation and gaps

Source inspection, not an exhaustive architecture audit:

- `src/api/server.ts` creates and lists missions, serves evidence and receipts,
  handles approvals, and exposes content-addressed artifacts.
- `src/api/webui.ts` is the existing embedded browser application. It provides
  mission dialogue, evidence, receipts, provider setup and workspace selection,
  but no guided multi-purpose task intake or deliverable-centred results view.
- `src/engine/engine.ts` owns configured missions, grants and closure. Existing
  authority presets are not equivalent to new role-specific least-privilege
  policies; do not relabel them without inspecting their actual grants.
- `src/capabilities/index.ts`, `src/contracts/proposals.ts` and
  `src/contracts/records.ts` define artifact execution and observations.
- `docs/documents.md` describes local document parsing. Parser support and
  extraction quality must be taken from executable code/tests, not assumed from
  this document's format list.
- `scripts/e2e-ci.mts` already supports hermetic browser checks with a mock model.

Codebase graph tools were not available in this session; these findings are
bounded direct-source observations. No negative/exhaustive graph claim is made.

## Product choices made for this proposal

These are implementation recommendations, not preferences supplied by the user:

1. Preserve Node/TypeScript, the current embedded UI, provider choices, lockfile,
   Dockerfile and local-first single-operator architecture. No new framework.
2. Start with files already in the active workspace. No browser upload service,
   remote URL ingestion or cloud storage connection in this release.
3. Export text/Markdown deliverables first. No promise of native Word, Excel or
   PowerPoint generation in this slice.
4. Retain the existing dark palette, typography fallbacks and component language;
   improve hierarchy and plain-language labels rather than rebrand the product.
5. Keep the existing generic mission flow and CLI/MCP compatibility. Guided
   workflows are additive, not a replacement for existing operator tools.

## Three guided workflows

### Compare documents

Input: user's decision/question and two to five individual workspace-relative source paths.
Output: a Markdown comparison with source references, differences, missing terms,
assumptions and questions to resolve. Do not invent missing prices or terms.

### Fix a coding issue

Input: problem/reproduction, relevant individual workspace paths, a free-text
description of the desired result, and a test command entered as an argv array,
never a shell-interpolated string.
Output: runtime-recorded changed files, actual test results, and a Markdown
handoff. Show a patch/diff only when grounded in runtime evidence; otherwise link
to the existing working-tree diff and label it as potentially including other work.

### Research supplied sources

Input: research question, a free-text description of the desired result, and one
to ten individual workspace-relative source paths.
Output: a Markdown brief distinguishing sourced findings, interpretations,
contradictions and unanswered questions. This is synthesis of supplied material,
not a claim of an exhaustive literature search or independent source validation.

Shared inputs: editable objective, desired-result description, workspace, sources,
provider/model selection, and an explicit review of scope before Run. Coding test
commands are explicit argv arrays executed from the workspace root with a
server-owned bounded timeout; no shell strings, environment overrides or custom
working directories. A coding workflow may edit submitted existing files only;
new files are artifact-only, while deletion and rename are denied or explicitly
escalated. Tasks may be revised through the existing follow-up mechanism, but
follow-ups retain immutable workflow authority and cannot change sources, write
scope, test argv or output policy; start a new mission for those changes.

## Intake, execution and permissions

- Add a small, server-owned workflow catalogue with stable IDs, version, required
  fields and output instructions. Instructions never confer tool authority.
- Add an optional structured `workflow` field to the existing `POST /missions`
  route; there is no separate `/missions.workflow` route. Old requests continue
  unchanged. The structured path rejects unknown IDs/versions, invalid counts,
  blank objectives, absolute/escaping paths and malformed test argv. It also
  rejects top-level `authorityLevel`, `customGrants`, and `customCriteria`, plus
  workflow-local authority/network/MCP/instruction fields; workflow policy is
  server-owned. Provider/model selection and bounded generic execution limits
  remain transport options and do not widen workflow authority.
  For a workflow request, transport `intent` is optional; when omitted, the
  validated workflow `objective` becomes the mission intent. If both are sent,
  they must be equal after trimming, so there is one durable user objective.
- Intake failures use a typed `WorkflowValidationError` with stable issue codes
  for unknown workflow/version, field shape, count, path containment, source
  existence, argv, and forbidden authority fields. The API maps these failures
  to `400` before provider/model resolution; it does not expose raw filesystem
  errors or silently strip policy-shaped input.
- Validate source existence and canonical containment using the project's
  environment/path mechanisms before starting a model or creating an executable
  task. A symlink escape must fail closed. Do not add a raw arbitrary-file API.
- Persist the selected workflow/version and validated intake in the existing
  durable `mission.opened` input. `src/contracts/records.ts` owns this strict
  journal contract. The optional `workflow` member is omitted for generic
  missions, so old records remain valid and existing generic records serialize
  byte-for-byte. New records store only `{ id, version, objective, desiredResult,
  sourcePaths, testArgv? }`; grants, instructions, provider credentials and
  source contents are never persisted as workflow metadata. Do not store task
  identity only in browser state or infer it later from model narration.
- Build the mission prompt deterministically from user inputs and server-owned
  instructions. The Engine receives a typed `WorkflowMissionSpec` containing
  validated intake, the server-selected catalog definition, and the deterministic
  prompt as a context addition; it never receives client grants or policy.
  Source contents, parsed documents, search results, shell/MCP output and other
  observations remain untrusted data under existing context assembly, never new
  system instructions. The Gate remains the only authority decision point.
- Document/research workflows have no initial filesystem-write, shell, git, MCP
  or web/network grants. Permit read-only workspace search constrained to the
  validated selected source paths, selected-source parsing, and mission-local
  artifact output using narrowly validated grants supported by the gate. The
  selected-path restriction is an enforced authority boundary, not a UI-only
  focus hint.
- Coding permits existing bounded source/doc/test writes and an explicit argv
  test command through the gate, plus search, artifact and necessary verification
  capabilities. It receives no wildcard MCP, arbitrary shell or network grants.
  The server captures each submitted file's canonical path and SHA-256 before
  dispatch. A coding `fs` grant carries these must-exist hashes; the Gate requires
  the proposal's `expectedBeforeHash` to match, and the capability's existing CAS
  check fails closed if the file was deleted, replaced, redirected through a
  symlink/junction, or changed after intake. New files, deletion and rename are
  not in the initial grant and require explicit escalation; the workflow policy
  never grants them automatically.
  `testArgv` is limited to 1–16 non-empty elements of at most 4096 characters,
  contains no NUL or shell control/metacharacter tokens, and runs from the
  workspace root with the server-owned bounded timeout.
- Show actual granted scope before dispatch. Changes beyond the envelope use
  existing explicit escalation; a recipe or model never approves an escalation.
- Preserve bearer bootstrap, Host/Origin checks, secret redaction and recovery
  acknowledgement. No payments, posting, emailing or deployment actions are added.

### Workflow authority contract

The API parses workflow intake before model resolution or mission creation and
passes a server-constructed `WorkflowMissionSpec` to the Engine. The Engine's
workflow branch calls the server-owned `deriveWorkflowEnvelope()` policy and
issues those grants through the existing `GrantStore` and Proposal Gate. It
does not call generic `deriveConfiguredEnvelope()` for workflow missions, and
it rejects workflow configurations containing `authorityLevel`, `customGrants`,
or `customCriteria`. The model receives neither a grant override nor an
authority-bearing prompt field.

Document/research grants are exactly `search` with `constraints.paths` equal to
the validated source files, `doc_parse` for those same files, and `artifact`.
They contain no `fs`, `shell`, `git`, `http`, `web_search`, `web_fetch`, or MCP
grant. Coding additionally receives bounded `fs` grants for the validated
submitted source/doc/test paths, `verify`, `artifact`, and one exact `shell`
grant for the validated `testArgv`; it receives no network, MCP, wildcard shell,
or unrestricted write grant. Existing approval/escalation remains the only
extension mechanism, and workflow policy rejects/escalates excluded capability
requests rather than silently inheriting generic defaults.

### Selected-path search contract

The smallest safe gate extension is to resolve a search proposal's optional
`pathPrefix` through the existing workspace `PathResolver` and match it against
the active search grant's `constraints.paths`. A workflow search proposal must
include a selected source path; a missing or out-of-scope prefix is rejected or
escalated before execution. Generic search grants without `paths` retain their
current workspace-wide behavior, so unrelated missions are not narrowed. This
conditional behavior is covered by workflow allow/deny tests and generic-search
compatibility tests. No OS-level isolation claim is made beyond what the Gate
enforces.

## Results, evidence and honest status

Add `GET /missions/:id/results`, an authenticated, read-only projection of the
existing journal. It returns task identity, runtime execution/closure status,
registered deliverables, criterion verdicts, pending approval requests, and
recorded failures or missing outputs. Rebuild it after restart; no second task
database and no mutable JSON summary becomes a truth source.

Deliverables come from `observation.artifact`, not every blob in the artifact
directory (which can contain source material, logs and intermediate content).
For text workflows, instruct the model to emit bounded content and register a
Markdown output through the existing `artifact` proposal. Verify content is
actually persisted through the capability-host staging path; add a regression
if artifact registration currently only returns metadata. An absent or broken
artifact is missing work, never a successful downloadable deliverable.

Preview/download must validate the hash shape, mission ownership from the
requesting mission's `observation.artifact` records, canonical artifact
containment, regular-file status, size, and actual content hash before reading.
Refuse malformed identifiers, cross-mission references, symlink escapes,
missing/corrupt files and oversized previews. Enforce limits before allocation
or reading, and use bounded reads rather than unbounded `readFileSync`.
Default preview limit: 256 KiB; default export limit: 2 MiB, disclosed in the UI.
Serve text/Markdown as inert escaped text; do not execute generated HTML or
render arbitrary model URLs. Downloads use safe generated filenames and
attachment headers. The existing `/missions/:id/artifacts` list and
`/missions/:id/artifacts/:hash` JSON routes must be hardened in place to expose
only observation-registered, hash-verified, bounded artifacts; do not leave an
authenticated but unbounded legacy route beside the new routes.

`outputPath` is not a filesystem destination and never grants a write path. It
is an optional, validated logical Markdown output label retained in mission
metadata and used only to choose a safe generated download filename. The
artifact capability remains the only way to register a deliverable; no route
writes to or reads from an arbitrary client-selected output path.

The Results view contains four sections:

1. **Your deliverables** — previews/downloads backed by registered artifacts.
2. **What was checked** — actual criterion outcomes, verification tier, recorded
   command/exit evidence, and source references where available.
3. **Needs your decision** — pending approval scope and explicit approve/deny.
4. **Still incomplete** — missing output, unresolved/failed criteria, parse
   limitations and runtime errors. A draft can exist even when the task fails.

Model-authored conclusions are labeled as such. A valid journal hash chain means
record integrity, not factual accuracy, source quality, or correct research.
Never relabel adjudicated or absent checks as mechanical passes. If legacy
closure says `verified`, retain it as a runtime field while showing the actual
verification tier and whether the workflow's expected output exists.

## Browser experience

Replace engineering-only welcome copy with a plain-language outcome prompt and
three keyboard-accessible starter buttons. Selecting one opens a compact intake
form with objective, source paths, expected output and permissions. Keep provider
and workspace settings available without crowding the task starter.

Make Results the primary handoff surface when a task finishes. Conversation,
Evidence and Receipt remain available; engineering tabs remain for coding work.
Existing missions without workflow metadata still open and show an appropriate
generic results/empty state. Preserve recent-task navigation and follow-ups.
The browser may persist a selected mission ID for navigation only. The bearer
token remains page-memory-only and is never stored in localStorage,
sessionStorage, cookies, journal records, or workflow metadata.

Include loading, empty, invalid-input, no-provider, permission-denied, unsupported
source, running, approval-waiting, failed and no-output states. No provider means
an actionable setup message, not a fabricated result. Provider/model IDs supplied
by the operator must remain unchanged.

## Acceptance criteria and verification

- Each starter opens its correct form; keyboard submission works, input survives
  a recoverable validation error, and narrow screens have no horizontal overflow.
- Valid structured intake creates a real mission, persists its workflow version,
  and remains readable after reopening the API with the same data directory.
- Old `mission.opened` records without `workflow` parse and replay unchanged;
  new generic missions omit the member; generic missions retain their current
  authority and API behavior after the contract extension.
- Bad intake is rejected before model execution; missing/escaping sources,
  unknown workflows, injected grants and unsafe argv have regression coverage.
- Deterministic model fixtures exercise each workflow through actual mission
  execution, artifact registration, Results preview and downloaded output bytes.
  These fixtures prove plumbing, not real-model output quality.
- Document/research fixtures cannot write workspace files, run shell/git/MCP,
  or access the network through generic defaults or model-generated requests;
  selected-path search and parsing are Gate-enforced. Coding cannot execute a
  different command merely sharing a prefix with the approved argv or widen
  its submitted write paths through a model request.
- Results preserve failed/inconclusive/adjudicated statuses and show missing
  output. Historical source/log blobs are not misidentified as deliverables.
- Artifact traversal, cross-mission access, tampering, hostile preview content,
  oversized content and absent files fail safely with useful UI states. The
  existing JSON artifact list/raw-read routes have compatibility tests proving
  that registered artifacts still work while unregistered, cross-mission,
  tampered, symlinked, and oversized files are refused.
- Existing authentication, recovery, generic missions, CLI and MCP tests remain
  green without modifying the unrelated pending MCP work.
- Run focused new tests first, then `npm test`, `npm run typecheck`,
  `npm run lint`, `npm run build`, and `npm run test:e2e`. Record baseline test-type
  failures separately; no weakened tests or lowered gates to make the feature pass.
- Keep `.nvmrc`, lockfile, Dockerfile and README current. Linux/Docker execution
  is an explicit unverified deployment gate until a daemon is available.

## Bounded implementation sequence

1. Workflow catalogue, intake validation, durable mission input and narrow grants;
   tests prove acceptance/rejection, authority, selected-path search, old-record
   compatibility and reopen behaviour.
2. Results projection and safe registered-artifact preview/export; tests prove
   persistence, ownership, corruption handling and honest verification labels.
3. Guided intake and Results UI in the existing app, browser coverage for all
   three starters and failure states, then integration checks and documentation.

Use independent implementation agents for bounded parts once this design is
approved. Coordinate shared API contracts before parallel edits. Review and test
the combined tree, commit only owned files after working slices, and do not push.

## Not included

Cloud hosting, accounts/teams, billing, native mobile apps, voice, uploads/OCR,
web literature search, autonomous sending/publishing/spending, persistent personal
memory, new marketplaces and native Office generation are deferred. No hard
delivery-date or adoption claim is made. Validate usefulness with real consenting
users before expanding the audience or declaring product-market fit.
