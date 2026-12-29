# Execution Log — 2026-12-21

Append-only record of this session. Workspace: `D:\quack pro`. Canonical product:
`D:\quack pro\forge` (Git repo, user changes preserved; nothing was reset).

## 1. Environment discovery

- FORGE: Node ESM TypeScript, mission runtime + ledger + gate + verifier +
  receipts + model router + multi-agent + MCP; CLI and web console.
- Node v26.11.1, npm 11.20.0, OpenCode 2.4.3, git 2.56.0, Docker 29.8.2.
- Pi: `@earendil-works/pi-coding-agent` 1.10.0 at `C:\Local AI\apps\pi`.
- Local AI: llama.cpp server **already running** on `127.0.0.1:8082`
  (Qwen4 35B A3B uncensored IQ2_XS + LoRA, 16K context). `:8081` (other Qwen4
  profile) not running; Ollama running but has no models.
- OpenCode providers authenticated: OpenRouter (no credits), GitHub Copilot,
  Hugging Face, Nvidia, SubQ, AgentRouter, OpenCode.
- Credentials were never read or printed. `forge/.env` declares
  `NVIDIA_API_KEY`; it was not loaded into this session.

## 2. Baseline

- `npm test` in forge: **550 passed, 0 failed** (113.8 s).
- Working tree already had user changes; they were left untouched.

## 3. Implementation

New code (all typechecked and linted):

- `src/harness/types.ts` — contracts (zod).
- `src/harness/parse.ts` — OpenCode and Pi JSONL parsers.
- `src/harness/opencode.ts`, `src/harness/pi.ts` — adapters.
- `src/harness/registry.ts` + `src/harness/index.ts` — registry, workspace claims.
- `src/environments/harness/process-runner.ts` — bounded process execution.
- `src/environments/harness/executable.ts` — Windows shim resolution without a shell.
- `src/model-router/local-harness.ts` — local endpoint adapter.
- `src/models/capability-registry.ts` — provenance-labelled model registry.
- `src/workflows/classifier.ts` — deterministic task classifier.
- `src/cli/cli.ts` — `harness`, `classify`, `models registry|route`.
- Tests: `test/harness/{parse,registry,adapters,executable}.test.ts`,
  `test/models/capability-registry.test.ts`, `test/workflows/classifier.test.ts`
  (26 tests, all passing).

Defect found and fixed during real runs: Pi exits 0 after an agent error
(context overflow). The adapter now parses error events and requires evidence of
work before reporting success; regression tests use scripted fake CLIs.

## 4. Real executions

| Command (abridged) | Outcome |
|---|---|
| `opencode run -m github-copilot/auto "Reply pong"` | pong; JSON event format captured |
| `opencode run -m openrouter/~deepseek/deepseek-flash-latest ...` | HTTP 402 (OpenRouter credits) → honest limitation |
| `forge harness run opencode "Create hello.txt..." --model github-copilot/auto` | succeeded, 17.9 s, artifact `hello.txt`, content verified |
| `forge harness run local-llama "17 plus 25?"` | succeeded, 26 s, correct answer |
| `forge harness run pi "Create pi-check.txt..." --provider local-qwen` (attempt 1) | false success exposed: context overflow, no file |
| same after fix + bounded context | succeeded, 19.4 s, artifact `pi-check.txt` = `pi works`, verified |
| `forge run "Create src/answer.ts ..."` (local provider, temp workspace) | mission `mis_01MABHSS...` closed `completed-unverified`; file content verified; receipt chain VALID (26 records) |
| `forge run "Create answer.txt ..."` (outside source tree) | gate rejected `out-of-grant`, escalation denied non-interactively → `blocked` (governance working) |
| Research task via OpenCode (MCP report, 16 citations) | succeeded in 200 s; `report.md` written; three cited URLs independently re-fetched and matched |
| Fallback mission (primary `127.0.0.1:9`, fallback local Qwen) | primary unreachable, fallback executed: `src/fallback.txt` = `recovered`; mission `mis_01MABJDR...` closed `completed-unverified` |
| Two harnesses in parallel on separate workspaces | OpenCode/Copilot 10.6 s → `a.txt` = A; Pi/local Qwen 14.0 s → `b.txt` = B; both verified |

## 5. Verification commands

- `npm run typecheck` → PASS
- `npm run lint` → PASS
- full suite → 595 passed, 0 failed (123 s): 550 baseline + 45 new tests

