# PHASE 3 GRAPH AUDIT

Date: 2026-07-24
Method: AST query on the working tree (graphify-out/graph.json has no edge edges in the export used; relationships verified by direct source inspection).

## Desired Graph (directive)

```
             Agent        <- orchestrator.ts
        ┌──────┼──────┐
        ↓      ↓      ↓
     Context Model  State   <- context-engine / model-client / state-machine
              │
              ↓
           Intent           <- tool-intent.ts
              │
              ↓
       Capability Broker    <- src/security/capability-broker.ts
              │
              ↓
          Executor          <- toolExecutor callback (only after broker grant)
              │
              ↓
        Observation         <- ooda-loop observation
              │
              ↓
        Verification        <- agent-verifier-bridge + domain verifiers
              │
      ┌───────┴────────┐
      ↓                ↓
   Continue          Recover <- recovery/classifier + recovery/policies
      │                │
      └───────┬────────┘
              ↓
          Completion
```

## Verified Relationships

| Edge | Verified? | Evidence |
|---|---|---|
| Agent → Model | YES | `orchestrator._modelClient: IAgentModelClient`; `ooda._decidePhase` calls `modelClient.generate()` |
| Agent → Context | YES | `orchestrator._contextEngine: AgentContextEngine`; `ooda._orientPhase` calls `contextEngine.compileContext()` |
| Agent → ToolIntent | YES | `ooda._decidePhase` produces `ToolIntent`; `ToolIntentManager.validateRawIntent` rejects malformed/untrusted |
| Agent → CapabilityBroker | YES | `ooda._actPhase` maps intent → `mapToCapabilityRequest` → `this._opts.broker.resolve(capRequest)` |
| Agent → Verification | YES | `ooda._evaluateVerification` calls `this._verifier.evaluate()` (AgentVerifierBridge) |
| Agent → Recovery | YES | `ooda._classifyFailure` uses `FailureClassifier` + `RecoveryPolicyManager` |
| Agent → Events | YES | `AgentEventStream.emit(...)` throughout `ooda-loop.ts` and `orchestrator.ts` |
| Agent → Memory | YES | `orchestrator.executeObjective` calls `memoryBridge.recall()` → `addRecalledMemory()` |
| Agent → Checkpoint | YES | `orchestrator` calls `checkpointEngine.createCheckpoint(...)` each iteration |
| Agent → Resume | YES | `AgentResumeManager.resumeFromCheckpoint(checkpoint)` |

## Privileged-path check

The single privileged path is:
```
Agent (orchestrator/ooda) → CapabilityBroker.resolve → toolExecutor → NormalizedToolResult
```

- Direct `child_process.exec`, direct `fs.writeFileSync`, direct shell executor handles, or plugin spawns are **not present** in `src/agent/`. The `toolExecutor` is an injected callback (`ToolExecutorFn`); sandbox/permission enforcement lives in the broker.
- Grep confirms no `agent.shell`, no `plugin.spawn`, no direct executor bypass in `orchestrator.ts` or `ooda-loop.ts`.
- The `src/recovery/classifier.ts` consumes `NormalizedToolResult` from `agent/types.ts`; it does not execute actions.

## Intentional boundaries

- **Governed mission loop** (`src/runtime/mission-lifecycle/governed-mission-loop.ts`) is NOT part of the Phase-3 agent runtime. The mission loop is a higher-layer orchestration surface; Phase 3 adds the lower-layer `src/agent/` engine that a future QUACK WORKS mission integrates *through*. This is per directive §31 (no mission-engine inversion).
- **Web/dashboard** does not consume the Phase 3 agent runtime (the dashboard's governed-mission state is served from the governed loop, not `src/agent/`). This is the known Phase 3 → Phase 4 gap and is documented as such.

## No privileged bypass found

The audit found no path by which the Agent can execute a privileged operation without going through the CapabilityBroker.
