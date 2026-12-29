# Mission System & Graph Scheduler Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Core Runtime Specification  
**Conformance:** P14 Mission State Machine, P15 Distributed Lease Coordination

---

## 1. Overview & Architecture

The Mission System is the durable execution backbone of QUACK. It manages complex, multi-stage software engineering objectives by converting them into Directed Acyclic Graphs (DAGs) of tasks, executing them under strict distributed leases, and ensuring complete crash recovery.

---

## 2. Mission Lifecycle State Machine

```
               +-----------+
               |  CREATED  |
               +-----+-----+
                     |
               +-----v-----+
               | PLANNING  |
               +-----+-----+
                     |
               +-----v-----+
               |  PLANNED  | <---------+
               +-----+-----+           |
                     |                 | (Replan)
               +-----v-----+           |
      +------> | EXECUTING | ----------+
      |        +-----+-----+
(Step Retry)         |
      |        +-----v-----+
      +------- | VERIFYING |
               +-----+-----+
                     |
               +-----v-----+
               | FINALIZING|
               +-----+-----+
                     |
         +-----------+-----------+
         |           |           |
   +-----v-----+ +---v----+ +----v------+
   | COMPLETED | | FAILED | | CANCELLED |
   +-----------+ +--------+ +-----------+
```

### 2.1 State Definitions & Invariants
- **`CREATED`**: Mission initialized with objective, configuration, and workspace boundaries.
- **`PLANNING`**: Executive brain decomposes objective into task DAG.
- **`PLANNED`**: DAG validated for acyclicity and resource feasibility.
- **`EXECUTING`**: Active task nodes are scheduled and dispatched to agent loops.
- **`VERIFYING`**: Verification engine runs objective probes against execution artifacts.
- **`FINALIZING`**: Git commit generation, branch merging, or artifact packaging.
- **`COMPLETED`**: All tasks verified and finalized successfully.
- **`FAILED`**: Unrecoverable error or verification failure exceeding retry limit.
- **`CANCELLED`**: Explicit operator abortion.

---

## 3. SQLite Lease & Epoch Fencing (P15)

To prevent split-brain execution and duplicate mutations across process restarts or concurrent instances, QUACK implements SQLite-backed distributed leases:

1. **Fencing Epochs**:
   Each mission lease holds a monotonic `epoch` integer. Any write operation must present the active lease and current epoch. If the epoch in SQLite is higher, the local worker is fenced out immediately.
2. **Heartbeat & Expiration**:
   Leases are acquired with a Time-to-Live (default 30 seconds) and must be refreshed via periodic heartbeats. Stale leases are automatically reclaimed by new worker processes.
3. **Atomic State Transactions**:
   All state transitions, task completions, and journal entries are committed within atomic SQLite transactions (`BEGIN IMMEDIATE`).

---

## 4. DAG Task Graph Scheduler

Missions decompose into a task graph:
- **Node**: An atomic subtask (e.g., `inspect_schema`, `modify_endpoints`, `run_tests`).
- **Edge**: Explicit data or execution dependency ($A \rightarrow B$ means $B$ requires $A$'s completion).
- **Concurrency Control**: Independent subtasks can execute in parallel up to the configured worker concurrency limit.
- **Dynamic Replanning**: If a task fails or yields unexpected environmental feedback, the Executive Brain can insert compensatory nodes or trigger an OODA replan without losing completed work.

---

## 5. Crash Recovery & Journal Replay

If the QUACK process terminates abruptly (power loss, SIGKILL, host crash):
1. Upon restart, the runtime scans the SQLite database for orphaned missions in `EXECUTING` or `VERIFYING` states with expired leases.
2. The runtime inspects the step journal to determine the exact state of the last uncommitted action.
3. If an action was mid-execution, the runtime inspects working copy git status and either rolls back the partial step or completes verification.
4. The mission resumes seamlessly from the exact last verified node.
