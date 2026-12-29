# PHASE 3 COMPLETION REPORT — Agentic Execution Engine

Date: 2026-07-24
Status: Implemented and verified. Full regression: 2366 pass, 0 fail. Typecheck: 0 errors. Build: clean.

## 1. Agent architecture

`src/agent/` is the authoritative Phase 3 agent runtime. The single orchestrator, `AgentOrchestrator` (`orchestrator.ts`), governs lifecycle: start, state transitions, OODA iterations, capability mediation, budget enforcement, anti-stall, checkpoints, cancellation, and resume. There is exactly one orchestrator class; there is no `AgentManager`, `AutonomousAgentEngine`, `MissionAgentEngine`, `ToolAgentRuntime`, or `ChatAgentRuntime` competing for authority.

Wiring: Orchestrator owns `OODALoopEngine` (per execution), `AgentStateMachine` (via its own transition table mirrored by the canonical `state-machine.ts` for resume), `AgentBudgetTracker`, `AntiStallGuard`, `ToolIntentManager`, `AgentContextEngine`, `AgentMemoryBridge`, `AgentCheckpointEngine`, `AgentResumeManager`, an injected `IAgentModelClient`, and an injected `AgentEventStream`. Every privileged action is mediated through `CapabilityBroker.resolve(...)` only.

## 2. Agent state machine

`state-machine.ts` implements the 12-state machine with `VALID_AGENT_TRANSITIONS` and `InvalidStateTransitionError`. Terminal states (`COMPLETED`, `FAILED`, `CANCELLED`) have no outgoing edges. The orchestrator maintains the same legal-transition table and emits `agent:state_change` events for every transition. Invalid transitions throw.

States: IDLE, UNDERSTANDING, CONTEXT_BUILDING, PLANNING, EXECUTING, OBSERVING, VERIFYING, RECOVERING, AWAITING_APPROVAL, COMPLETED, FAILED, CANCELLED.

## 3. OODA implementation

`ooda-loop.ts` `OODALoopEngine.runIteration` executes one bounded iteration: OBSERVE (last result/logs/diffs), ORIENT (context compile from `AgentContextEngine.compileContext().formattedPrompt` + plan step), DECIDE (model or heuristic → `IterationDecision`), ACT (ToolIntent → CapabilityRequest → broker.resolve → executor → NormalizedToolResult), VERIFY (`AgentVerifierBridge.evaluate`), then record outcome. Each iteration returns a full `IterationRecord` with iteration id, index, state, decision, capability request/decision, tool result, observation, verification, outcome, durationMs, timestamp.

## 4. Planning

`src/planning/types.ts` defines `ExecutionPlan` and `PlanStep` (explicit, inspectable). `src/planning/planner.ts` decomposes objectives into 3-step plans; explicit step lists override. `src/planning/re-planner.ts` revises failed plans with reason, recovery steps, and version increments. The orchestrator accepts a plan (`ExecutionPlan`) and attaches it to UNDERSTANDING/CONTEXT_BUILDING.

## 5. Tool intent

`tool-intent.ts` validates untrusted model output (`validateRawIntent` rejects non-objects, missing `toolName`) and maps intents to broker-shaped `CapabilityRequest` via `buildToolCapabilityRequest` with `permission`, `capabilityId`, `action`, and `resource` (kind/path/command/host). Unknown tools degrade to a permission that the default broker deny-lists (`external.write`), which is a safe-by-default choice.

## 6. Context integration

`context-engine.ts` builds a prompt from provenance-tagged items (SYSTEM/USER/MISSION/FILE/TOOL/VERIFICATION/MEMORY/EVENT/OBSERVATION) with trust levels, per-item priority, token budgets, deterministic ordering, and prune-at-capacity. Untrusted file/tool contents are wrapped with isolation markers. The orient phase compiles context; the observe/act phases append tool results and observations back to the context. Context is not authoritative: state + plan are.

## 7. Memory integration

`memory-bridge.ts` is the single memory surface: `recall()` (relevance-scored, bounded) and `remember()` (persist), with sanitation of injected `system-reminder` tags. Memory items enter context as supporting evidence with `MEMORY` provenance; they never mutate execution state.

## 8. Model Gateway integration

`model-client.ts` defines `IAgentModelClient` (the Phase 1 Model Gateway seam) and `DefaultAgentModelClient` (heuristic used when no provider is wired). The orchestrator receives the client via options; tests inject scripted clients. No direct provider instantiation happens in the agent.

## 9. Capability integration

All privileged operations route through the Phase 2 `CapabilityBroker`. The default broker is `PermissionBackedCapabilityBroker` with an allow-list of agent-tool permissions. The broker returns a structured `CapabilityDecision` (outcome: ALLOW/DENY/REQUIRE_APPROVAL/CONSTRAIN/TIMEOUT). Denials are normalized into `NormalizedToolResult` via `ToolResultNormalizer`.

## 10. Verification

`src/verification/` provides `AgentVerifierBridge` and three domain verifiers (coding, research, general). The OODA loop calls `evaluate()` on every iteration with the objective, the final answer (for FINISH decisions), the tool results, and the diff evidence. ACTION SUCCESS does not imply OBJECTIVE SUCCESS — a FINISH with no supporting evidence fails verification.

## 11. Recovery

`src/recovery/` provides `FailureClassifier` (PERMISSION/RESOURCE/VALIDATION/MODEL/TRANSIENT/PERMANENT categorization) and `RecoveryPolicyManager` (retry-with-backoff, adapt-arguments, request-approval, replan-step, prune-context, fail-terminal). The OODA loop classifies each failing tool result; recovery actions route to RECOVER, AWAIT_APPROVAL, or FAIL. Per-tool attempt counts trip `FAIL_TERMINAL` to prevent infinite retries.

## 12. Budgets

`budget.ts` `AgentBudgetTracker` enforces `maxIterations`, `maxToolCalls`, `maxWallClockMs`, `maxTokens`, and `maxConsecutiveFailures`. Exceeding any cap returns a structured `BudgetCheckResult` with `exceeded`, `reason`, `currentUsage`, and `budget`. The orchestrator fails the agent on budget exhaustion and emits `agent:budget_exceeded`.

## 13. Cancellation

`AgentOrchestrator.cancel(reason)` sets the atomic cancelled flag. The OODA loop checks cancellation after every iteration; the loop exits immediately, transitions to `CANCELLED`, emits `agent:cancelled`, and returns a result with `state: "CANCELLED"`. No hidden continuation occurs.

## 14. Checkpoint/resume

`checkpoint.ts` `AgentCheckpointEngine.createCheckpoint` captures agentId, objective, state, iteration, plan, budget usage, iteration history, and redacted context items. `resume.ts` `AgentResumeManager.resumeFromCheckpoint` rehydrates a fresh orchestrator with the same objective, budget usage, context items, and history; stale approvals are not reused because the new run re-running the OODA loop re-issues capability requests.

## 15. Prompt-injection defenses

- Untrusted repository content (files, tool output) is wrapped with `[FILE CONTENT ...]` / `[TOOL RESULT ...]` markers and tagged `UNTRUSTED` in the context engine.
- Memory content is sanitized via `_sanitizeForPrompt` (system-reminder/instructions tags filtered) before being added as MEMORY provenance.
- Capability requests are treated as untrusted model intent and are validated by the broker's fail-closed parser.
- Secrets are redacted from checkpoint context before persistence (orchestrator applies a secret-pattern filter).

## 16. CLI

`src/cli/commands.ts` adds `commandAgent(context, objective)`. `src/cli.ts` adds the `agent <objective>` parse case, dispatch, and help text. The command runs the Phase 3 orchestrator directly (no full system spin-up), supports `--json`, and returns exit code 0 on COMPLETED, 1 on FAILED/CANCELLED, 2 on usage error.

## 17. Web

Not wired in this phase. The existing governed-mission dashboard continues to serve `governed-missions` views. Phase 3 does not claim fake web telemetry; no "AI brain" panels were added.

## 18. Evaluation scenarios

The 73 agent tests cover: single-iteration completion, repeated-action anti-stall, broker mediation, broker denial, cancellation, budget exhaustion, illegal transition rejection, checkpoint creation, checkpoint-resume rehydration, and secret redaction in checkpoints.

## 19. Adversarial scenarios covered

- Infinite loop blocked by iteration budget (budget test).
- Repeated identical action blocked by anti-stall (`orchestrator.test.ts`).
- Fabricated completion blocked: "agent cannot self-declare completion via text alone" test.
- Permission denial surfaces as DENIED; approval-required surfaces as AWAIT_APPROVAL.
- Cancellation honored mid-iteration (`orchestrator.test.ts`).
- Checkpoint serialization redacts credentials.

## 20. Test counts

Full regression (`npm test`): **2366 pass, 0 fail, 2 skipped** (pre-existing skips). Agent-specific new tests: 74. Typecheck: 0 errors. Build: clean.

## 21. Remaining risks (documented, not hidden)

- Web/dashboard is not yet wired to the Phase 3 engine — known gap for Phase 4.
- Mission loop (`src/runtime/mission-lifecycle/governed-mission-loop.ts`) still uses its own loop driver, not `src/agent/AgentOrchestrator`. Phase 3 deliberately preserves that boundary (the mission engine embeds *above* the agent, not the other way around).
- Real provider integration (streaming LLM through the gateway) is a follow-up: `IAgentModelClient` is the seam; the default heuristic client is deterministic and used when no real provider is injected.
- Anti-stall `hasSideEffects` currently treats SUCCESS as a side-effect indicator; a richer side-effect matrix is a Phase 4 improvement.
