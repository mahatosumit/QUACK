# Harness Adapters

**Status:** implemented and exercised against real harnesses (2026-12-21)
**Code:** `src/harness/`, `src/environments/harness/`, `src/model-router/local-harness.ts`

A *harness* is an external agent runtime that FORGE can delegate a bounded unit of
work to. The adapter layer gives every harness the same typed contract, so adding
one is a registration, not a redesign.

## Why adapters instead of re-implementing the harnesses

OpenCode and Pi already own interactive agent loops, tool execution and session
state. FORGE's value is the governed envelope around the work: who may act, in
which workspace, with which budget, and what evidence came back. The adapter
delegates execution and converts the harness's own event stream into FORGE
evidence instead of trusting a prose summary.

## Contract

`src/harness/types.ts` (zod-validated at the boundary):

| Type | Meaning |
|---|---|
| `HarnessCapabilities` | Declared abilities: tool use, file edits, shell, structured output, sessions, worktrees, local execution, enforceable read-only mode. |
| `HarnessProbe` | Availability + version + detail + latency. Cheap: never runs a model. |
| `HarnessRequest` | Prompt, isolated workspace, optional model/provider, timeout, output cap, read-only flag, metadata. |
| `HarnessResult` | Status (`succeeded \| failed \| timed-out \| cancelled`), exit code, text output, session id, file artifacts, usage (tokens/cost), errors, tool-call count, duration, redacted argv. |

`HarnessAdapter` is the interface: `id`, `capabilities`, `probe()`, `execute()`.

## Adapters

| Adapter | Transport | Real capabilities | Notes |
|---|---|---|---|
| `opencode` | `opencode run --format json` (process) | streaming, tool use, file edits, shell, structured output, sessions, worktrees (`readOnlyMode: false`) | Resolves the npm shim to its real `.exe` instead of running `cmd.exe`. Models come from OpenCode's own provider configuration; FORGE never reads those credentials. Currently **refused by `HarnessRegistry.execute`** (both write-capable and `--read-only` requests fail closed until governed FORGE mission integration exists). |
| `pi` | `node <pi-cli> -p --mode json` (process) | streaming, tool use, file edits, shell, structured output, sessions, local models, enforceable read-only via `--tools` allowlist | Runs with `--no-context-files --no-skills --no-prompt-templates` by default so a delegated task does not inherit the operator's whole global instruction set; opt in per request with metadata. |
| `local-llama` | OpenAI-compatible HTTP | streaming, local execution, enforceable read-only (text only) | Lives in `src/model-router/` because it touches the network. Talks to llama.cpp / any compatible endpoint. |

## Discovery and configuration

No path is hardcoded. Adapters read, in order, explicit `HarnessConfig`, then the
environment:

| Variable | Used by | Meaning |
|---|---|---|
| `OPENCODE_BIN` | opencode | Executable or npm shim name/path (default `opencode`). |
| `PI_NODE_BIN` | pi | Node executable (default `node`). |
| `PI_CLI_ENTRY` | pi | Path to `@earendil-works/pi-coding-agent/dist/bundle/cli.js`. |
| `PI_AGENT_DIR` | pi | Pi config directory (provider/model definitions live there). |
| `LOCAL_MODEL_BASE_URL` | local-llama | e.g. `http://127.0.0.1:8082/v1`. |
| `LOCAL_MODEL_ID` | local-llama | Served model alias. |
| `LOCAL_MODEL_API_KEY_ENV` | local-llama | Env var holding the API key; llama.cpp accepts any value. |

Example (no secrets):

```powershell
$env:PI_CLI_ENTRY = "C:\path\to\pi-coding-agent\dist\bundle\cli.js"
$env:PI_AGENT_DIR = "C:\path\to\pi-agent-config"
$env:LOCAL_MODEL_BASE_URL = "http://127.0.0.1:8082/v1"
$env:LOCAL_MODEL_ID = "qwen4-35b-a3b"
```

## CLI

```bash
forge harness list                 # adapters and their capabilities
forge harness probe [id]           # availability, version, latency
forge harness run pi "Inspect the repo" --workspace ./scratch --read-only --provider local-qwen --model qwen4-35b-a3b
forge harness run local-llama "Summarize this" --read-only --timeout 120000
# Note: `opencode` declares `readOnlyMode: false` and has no governed write
# mission wiring yet, so `HarnessRegistry.execute("opencode", ...)` refuses
# both `--read-only` and write-capable requests fail-closed:
# forge harness run opencode "Fix the failing test" --workspace ./repo
```

`HarnessRegistry.execute` fails closed whenever `readOnly !== true` (write-capable
execution is not permitted outside the governed FORGE mission lifecycle) AND
whenever `!adapter.capabilities.readOnlyMode`. Because `opencode` sets
`readOnlyMode: false`, it cannot run via `HarnessRegistry.execute` until
either governed write integration or verified mechanical read-only enforcement
is implemented.

## Safety properties (mechanically tested)

- **No shell.** Processes are spawned with `shell: false`; the prompt is exactly one
  argv element. Windows npm shims are *read* and resolved to their real target
  (`src/environments/harness/executable.ts`) rather than handed to `cmd.exe`.
- **Bounded.** Wall-clock timeout with process-tree termination, output byte cap,
  cooperative cancellation via `AbortSignal`.
- **No false success.** `succeeded` requires exit code 0, no parsed harness errors,
  and evidence of work (text, artifact, or tool call). Pi exits 0 after an agent
  error (e.g. context overflow); the parser reads the error event and the result is
  `failed`. Tested with a scripted fake CLI.
- **Exclusive workspaces.** The registry claims a workspace path for the duration
  of an execution; a second concurrent writer gets `WorkspaceClaimError`. Tested.
- **Prompt redaction.** The recorded `command` contains `<prompt>`, never the
  prompt text, so receipts and logs do not leak workspace data.

## Verified runs (real, 2026-12-21)

| Scenario | Harness / model | Result |
|---|---|---|
| Coding/file task | OpenCode 2.4.3 · `github-copilot/auto` | `succeeded`; wrote `hello.txt`; artifact reported; content independently verified. OpenRouter was configured but returned HTTP 402 (no credits), so it could not be the route. |
| File task with tools | Pi 1.10.0 · local Qwen4 35B A3B (llama.cpp :8082) | `succeeded`; wrote `pi-check.txt`; content `pi works` independently verified; 13 in / 32 out tokens. |
| Plain completion | local-llama · local Qwen4 35B A3B | `succeeded`; correct arithmetic answer in 26 s. |
| Agent error with exit 0 | Pi · local Qwen (first attempt, 16K context) | Correctly reported `failed` after the fix: context overflow (37,606 > 16,384 tokens) because context files and skills were inherited. Retry with bounded context succeeded. |

## Known limitations

- Windows command-line length bounds the prompt (~32K characters) for process
  harnesses. The schema allows 200K; a very long prompt should go through a file
  reference instead.
- OpenCode declares `readOnlyMode: false` and has no documented read-only
  flag, so `HarnessRegistry.execute("opencode", ...)` refuses both write-capable
  requests and `--read-only` requests fail-closed (the 2026-12-21 probe ran the
  lower-level adapter directly outside `HarnessRegistry.execute`).
- Harness sessions are isolated per run by default (`--no-session` for Pi); session
  resume is a capability but not yet exposed as a CLI flag.
- Usage/cost is only as good as the harness's own reporting. Pi reports tokens but
  no cost for local models; OpenCode reports both.
```
