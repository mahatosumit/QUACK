# Authoritative Runtime Source of Truth Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Runtime Architecture & Persistence Specification  
**Status:** Canonical Baseline

---

## 1. Overview & Single-Authority Principle

In QUACK, **every piece of runtime state has exactly one authoritative owner and backing store**. In-memory caches, UI viewmodels, CLI terminal states, and SSE streams are ephemeral projections derived from canonical backing stores.

```
+-----------------------------------------------------------------------------------+
|                            QUACK RUNTIME STORAGE TOPOLOGY                         |
|                                                                                   |
|  +-----------------------+  +------------------------+  +----------------------+  |
|  |     SQLITE ENGINE     |  |   JSONL / EVENT LOG    |  |  CONTENT-ADDRESSED   |  |
|  | (Missions, Tasks,     |  | (Audit Traces, Step    |  |       STORAGE        |  |
|  |  Leases, Approvals)   |  |  Journals, Event Bus)  |  | (Artifacts, Evidence)|  |
|  +-----------------------+  +------------------------+  +----------------------+  |
+-----------------------------------------------------------------------------------+
```

---

## 2. State Ownership & Persistence Mapping

| State Entity | Canonical Owner | Storage Backend | Consistency Model | Recovery Strategy |
|---|---|---|---|---|
| **Session State** | `SessionManager` | SQLite / Session Checkpoint File | Strong Consistency | Journal replay + snapshot hydration |
| **Mission State** | `GovernedMissionLoop` | SQLite `missions` table | Strong Consistency / Lease Fenced | Fencing token validation + crash recovery loop |
| **Task Graph & State** | `TaskStore` / `Planner` | SQLite `tasks` table | Strong Consistency | Dependency DAG validation on resume |
| **Event History** | `EventBus` / `AuditLog` | Append-only JSONL / Memory Ring Buffer | Append-only Ordered | Monotonic timestamp + causal chaining |
| **Artifacts & Evidence** | `EvidenceExperienceStore` | Content-addressed SHA-256 Storage | Immutable Content-Addressed | Hash digest re-verification |
| **Capability Approvals** | `ApprovalStore` / `CapabilityBroker` | SQLite `approvals` table | Single-Use Cryptographic Signed | Token expiration + nonce checking |
| **Execution Leases** | `DistributedLeaseCoordinator` | SQLite `leases` with fencing epoch | At-most-once Lease Coordination | Epoch increment on leader handover |

---

## 3. Entity Schemas & Invariants

### 3.1 Session Entity
- **ID Pattern**: `ses_[timestamp]_[entropy]`
- **Invariants**:
  - A session can host multiple sequential or concurrent missions.
  - Session configuration (mode, workspace root, model preferences) is immutable during mission execution.
  - All missions spawned within a session inherit the session's workspace path boundaries.

### 3.2 Mission Entity
- **ID Pattern**: `gov_[timestamp]_[entropy]`
- **Invariants**:
  - Exact lifecycle transitions: `CREATED` $\to$ `PLANNING` $\to$ `PLANNED` $\to$ `EXECUTING` $\to$ `VERIFYING` $\to$ `FINALIZING` $\to$ `COMPLETED` (or `FAILED` / `CANCELLED`).
  - An executing mission must hold an active lease with a valid fencing epoch.
  - Step attempts are immutably logged to the step attempt journal.

### 3.3 Event Entity
- **ID Pattern**: `event_[timestamp]_[entropy]`
- **Invariants**:
  - Monotonically increasing timestamps within a causation sequence.
  - Mandated correlation fields: `sessionId`, `missionId`, `taskId`, `executionId`, `causationId`.
  - Secret redaction is enforced before serialization and dispatch.

### 3.4 Capability Approval Entity
- **ID Pattern**: `appr_[timestamp]_[entropy]`
- **Invariants**:
  - Approvals are cryptographically signed using session keys.
  - Approvals are single-use (`used: boolean`) and time-bounded (`expiresAt: IsoTimestamp`).
  - Destructive actions require explicit human confirmation.

---

## 4. Crash Recovery & Resilience Guarantees

1. **At-Most-Once Execution**: Distributed leases prevent split-brain execution across multiple worker processes.
2. **Deterministic Step Replay**: When recovering from a crash, the runtime verifies the step attempt journal against the latest checkpoint.
3. **Evidence Integrity**: All verification evidence produced during execution is stored with cryptographic digests, preventing tampering or false completion claims.
