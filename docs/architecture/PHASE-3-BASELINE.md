# PHASE 3 BASELINE — Agentic Execution Engine

Date: 2026-07-24
Objective: Inventory of the Phase 3 Agentic Execution Engine as implemented in `src/agent/`, its companion subsystems, and the wiring results.

## Component Classification Summary

| Component | Path | Classification | Notes |
|---|---|---|---|
| Agent Orchestrator | `src/agent/orchestrator.ts` | IMPLEMENTED | 12-state machine, budgets, checkpoints, cancellation, capability-broker mediation |
| Agent State Machine | `src/agent/state-machine.ts` + types | IMPLEMENTED | Deterministic 12-state; invalid transitions rejected with `InvalidStateTransitionError` |
| OODA Loop | `src/agent/ooda-loop.ts` | IMPLEMENTED | OBSERVE -> ORIENT -> DECIDE -> ACT -> VERIFY; anti-stall; verification-driven completion |
| Tool Intent | `src/agent/tool-intent.ts` | IMPLEMENTED | Validates raw intents; maps to `CapabilityRequest` via `buildToolCapabilityRequest` |
| Tool Result Normalizer | `src/agent/tool-result.ts` | IMPLEMENTED | SUCCESS/FAILURE/DENIED/APPROVAL_REQUIRED/TIMEOUT/CANCELLED/PARTIAL/UNAVAILABLE |
| Budget Tracker | `src/agent/budget.ts` | IMPLEMENTED | Iterations, tool calls, wall clock, tokens, consecutive failures |
| Anti-Stall Guard | `src/agent/anti-stall.ts` | IMPLEMENTED | REPEATED_IDENTICAL_ACTION, REPEATED_IDENTICAL_FAILURE, OSCILLATION, NO_PROGRESS |
| Context Engine | `src/agent/context-engine.ts` | IMPLEMENTED | Provenance + trust tagging; token-budget pruning; deterministic priority ordering |
| Memory Bridge | `src/agent/memory-bridge.ts` | IMPLEMENTED | In-memory store, scoped retrieval, sanitized prompt blocks |
| Model Client | `src/agent/model-client.ts` | IMPLEMENTED | `IAgentModelClient` interface + heuristic default |
| Checkpoint | `src/agent/checkpoint.ts` | IMPLEMENTED | Deterministic serialization with checksum; secret redaction at orchestrator layer |
| Resume | `src/agent/resume.ts` | IMPLEMENTED | Rehydrates state machine + budget + context + iteration history from checkpoint |
| Streaming | `src/agent/streaming.ts` | IMPLEMENTED | AgentEventStream with bounded event history |
| Types | `src/agent/types.ts` | IMPLEMENTED | 12-state union, budget, iteration record, tool result, events |
| Capability Broker | `src/security/capability-broker.ts` | IMPLEMENTED (Phase 2) | Unmodified; consumed by orchestrator + ooda-loop |
| Verification Bridge | `src/verification/agent-verifier-bridge.ts` | INTEGRATED | Wired into OODA `_evaluateVerification` |
| Domain Verifiers | `src/verification/domain-verifiers.ts` | INTEGRATED | CodingVerifier / ResearchVerifier / GeneralObjectiveVerifier |
| Recovery Classifier | `src/recovery/classifier.ts` | INTEGRATED | Wired into OODA `_classifyFailure` |
| Recovery Policies | `src/recovery/policies.ts` | INTEGRATED | Wired into OODA recovery action determination |
| Recovery Engine | `src/recovery/recovery-engine.ts` | IMPLEMENTED | Exported via `src/recovery/index.ts` |
| CLI `quack agent` | `src/cli/commands.ts` + `src/cli.ts` | IMPLEMENTED | `commandAgent` + `agent` parse case + dispatch; JSON and human output |
| Web Dashboard | `src/dashboard/` | PARTIAL | Not yet wired to Phase-3 agent runtime; governed-mission dashboard exists |
| Governor/Mission Engine | `src/runtime/mission-lifecycle/*` | IMPLEMENTED (pre-existing) | Uses `governed-mission-loop`, NOT the Phase-3 `src/agent/` |

## What Changed in This Phase

1. `src/agent/` was reconstructed to compile against its own current API surfaces (`AgentContextEngine.compileContext`, `AgentEventStream.subscribe`, `AgentResumeManager.resumeFromCheckpoint`, anti-stall `inspect()`, `DefaultAgentModelClient`).
2. Tool-intent mapping now uses `buildToolCapabilityRequest` and the permission-backed capability contract so every privileged request matches `capabilityIdForPermission(permission)` as the CapabilityBroker requires.
3. Verification is no longer tool-success-is-objective-success: the OODA `_evaluateVerification` consults `AgentVerifierBridge` with the objective, final answer, and tool results.
4. Recovery is classified through `FailureClassifier` + `RecoveryPolicyManager` with per-tool attempt tracking; exhaustion routes to `FAIL_TERMINAL` -> `FAILED`.
5. Secret redaction is applied before context items are persisted to checkpoints.
6. CLI gained a `quack agent "<objective>"` command driving the Phase 3 orchestrator with `--json` output and deterministic exit codes.

## Test Coverage Added

* `src/agent/state-machine.test.ts` — 8 tests
* `src/agent/budget.test.ts` — 9 tests (iteration, tool, token, wall-clock, failure budgets)
* `src/agent/anti-stall.test.ts` — 6 tests
* `src/agent/tool-intent.test.ts` — 6 tests
* `src/agent/context-engine.test.ts` — 5 tests
* `src/agent/memory-bridge.test.ts` — 5 tests
* `src/agent/checkpoint.test.ts` — 4 tests
* `src/agent/orchestrator.test.ts` — 10 tests
* `src/planning/planner.test.ts` — 5 tests
* `src/verification/agent-verifier-bridge.test.ts` — 6 tests
* `src/recovery/recovery.test.ts` — 10 tests

Total new tests: 74. Baseline preserved: full suite `npm test` = 2366 pass, 0 fail (2,366 > baseline 2,292).
