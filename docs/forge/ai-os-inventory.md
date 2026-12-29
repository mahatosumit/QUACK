# AI OS Component and Integration Inventory

Snapshot 2026-12-21. Status vocabulary: **reused** (existing, untouched),
**adapted** (existing, extended), **new** (added this session), **blocked**
(cannot run in this environment).

## Kernel (FORGE)

| Component | Location | Status | Evidence |
|---|---|---|---|
| Mission engine / ledger / receipts | `forge/src/engine`, `src/ledger` | reused | 595-test suite; real missions `mis_01MABHSS…`, `mis_01MABJDR…`; receipt chain VALID |
| Proposal gate / grants / escalation | `forge/src/gate`, `src/grants` | reused | out-of-grant write blocked the mission (real run) |
| Verifier | `forge/src/mission-engine/verifier.ts` | reused | failure-path test in suite; real mission closed `completed-unverified` honestly |
| Model router + fallback | `forge/src/model-router/router.ts` | adapted | CLI run path now honours the configured fallback model; real dead-primary run succeeded on local Qwen |
| Multi-agent authority | `forge/src/multi-agent` | reused | phase 1/2a/2b/2c suites |
| MCP client/server | `forge/src/mcp`, `src/capabilities/mcp.ts` | reused | MCP suites |
| Web console / REST / SSE | `forge/src/api` | reused | API suites |

## Harnesses

| Harness | Location | Status | Evidence |
|---|---|---|---|
| OpenCode 2.4.3 | `forge/src/harness/opencode.ts` | new | real file task succeeded; artifact verified |
| Pi 1.10.0 | `forge/src/harness/pi.ts` | new | real file task on local Qwen; artifact verified; false-success case fixed |
| Local llama.cpp endpoint | `forge/src/model-router/local-harness.ts` | new | real completion and Pi runs on `127.0.0.1:8082` |
| Bounded process runner | `forge/src/environments/harness/process-runner.ts` | new | timeout/claim tests |
| Shell-free executable resolution | `forge/src/environments/harness/executable.ts` | new | shim-resolution tests |

## Models and providers

| Resource | Status | Notes |
|---|---|---|
| Local Qwen4 35B A3B (llama.cpp :8082, 16K ctx) | available | running server, discovered not assumed |
| OpenRouter | configured, blocked | account has no credits (HTTP 402) |
| GitHub Copilot | available | used for OpenCode cloud runs |
| NVIDIA NIM | configured | key declared in `forge/.env`, not loaded or printed |
| Pi agent config | reused | `C:\Local AI\config\pi-qwen4-uncensored` |

## Tooling discovered

| Tool | Status | Use |
|---|---|---|
| REA (`rea`, `rea-agents`) | available | not needed: source was directly inspectable |
| codebase-memory-mcp | available | not used: no index for these projects |
| OpenCode 2.4.3 / Pi 1.10.0 | available | harnesses |
| Docker 29.8.2, git 2.56.0 | available | not needed this session |
| Ollama | running, no models | not used |

## Reference repositories inspected

`quack-current-worktree` (QUACK), `opencode-2` (OpenCode source),
`hermes-agent-main` (Hermes), `research-repos/deepseek-harness`. FORGE already
consolidates the relevant patterns; no duplicate framework was introduced.
