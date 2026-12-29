# Agent Runtime & Execution Loop Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Runtime Specification  
**Conformance:** P11 Autonomous Governed Agent Loop

---

## 1. Executive Summary

The QUACK Agent Runtime governs the cognitive execution lifecycle of autonomous and interactive agents. It enforces the **OODA (Observe $\rightarrow$ Orient $\rightarrow$ Decide $\rightarrow$ Act)** cycle, bounded by strict resource budgets, anti-stall invariants, and capability-brokered action execution.

---

## 2. The OODA Execution Cycle

```
      +-------------------------------------------------------------+
      |                                                             |
+-----v-------+       +---------------+       +------------+       +---v----+
|   OBSERVE   | ----> |    ORIENT     | ----> |   DECIDE   | ----> |  ACT   |
| Read State  |       | Assess Intent |       | Synthesize |       | Broker |
| Tool Output |       | & Constraints |       | Tool Calls |       | Exec   |
+-------------+       +---------------+       +------------+       +--------+
```

### 2.1 Observe
- Collects environmental feedback: working directory status, tool output streams, git diffs, compilation errors, and verification probe results.
- Ingests user input and external signals through the Quack Event Bus.
- Sanitizes incoming observations against delimiter breakout and injection vectors.

### 2.2 Orient
- Integrates observations with canonical memory (`Memory OS`) and active mission state.
- Re-evaluates goal progression and remaining task dependencies in the active DAG.
- Checks execution metrics against safety budgets (remaining steps, token consumption, elapsed wall-clock time).

### 2.3 Decide
- Invokes the Governed Model Runtime with composed, budget-capped instructions.
- Determines whether to emit reasoning tokens, issue a structured tool invocation, request user clarification, or transition to verification.
- Validates model output schema against strict action contracts.

### 2.4 Act
- Dispatches tool invocations through the `CapabilityBroker` (P12/P13).
- Emits execution telemetry (`model.stream.chunk`, `agent.step`, `tool.invoked`).
- Records action outcome into the durable mission journal.

---

## 3. Anti-Stall, Anti-Oscillation & Loop Detection

Autonomous loops are susceptible to failure cycles: repeating failed tool calls, oscillating between file states, or entering semantic loops. QUACK enforces deterministic anti-stall invariants:

1. **Repetitive Action Suppression**:
   If an agent attempts the identical tool call with identical arguments three consecutive times without state change, the loop halts and forces an orientation replan or user escalation.
2. **Oscillatory State Detection**:
   Tracks hash states of modified files. If file $F$ reverts between hashes $H_A \leftrightarrow H_B$ more than twice within five steps, the loop flags an oscillation violation and suspends execution.
3. **Progress Verification Gating**:
   A step is only credited as progressing if it reduces unresolved compiler diagnostics, satisfies a verification probe, or passes a dependency checkpoint.

---

## 4. Resource Budget Envelopes

Every agent execution is bounded by an immutable `ExecutionBudget`:

| Metric | Interactive Default | Autonomous Mission Default | Hard Maximum |
|---|---|---|---|
| **Max Iterations** | 10 steps | 50 steps | 200 steps |
| **Model Token Budget** | 100,000 tokens | 500,000 tokens | 2,000,000 tokens |
| **Wall Clock Timeout** | 120 seconds | 1,800 seconds | 7,200 seconds |
| **Max Tool Invocations** | 20 calls | 150 calls | 500 calls |

When any budget threshold is exceeded, the loop terminates immediately with `EXHAUSTED_BUDGET` status and captures an audit snapshot.

---

## 5. Multi-Provider Seam & Secret Redaction

The `GovernedModelRuntime` abstracts LLM providers (Anthropic Claude, Ollama, DeepSeek, OpenAI-compatible endpoints) behind a unified streaming interface:
- **Wire Redaction**: Real-time streaming chunks are stripped of API keys (`sk-...`), bearer tokens, and configured sensitive environment variables before hitting network sockets or disk logs.
- **Fail-Closed Governance**: If an agent lacks `provider.invoke` capability authority, model requests are rejected at the broker seam before any external network connection is established.
- **Event Bus Bridging**: All streaming events are broadcast on `QuackEventBus` for multi-client visibility.
