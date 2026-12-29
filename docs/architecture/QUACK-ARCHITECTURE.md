# QUACK System Architecture Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Core System Architecture Specification  
**Status:** Canonical Baseline

---

## 1. Vision & Core Operating Principles

QUACK is an open-source, AI-native operating environment built on three foundational tenets:
- **"Think. Build. Achieve."**
- **"Your AI-native Operating Environment"**
- **"More Context. Better Reasoning. Real Outcomes."**

Unlike conventional chat assistants or unconstrained scripting wrappers, QUACK operates as a governed cognitive operating system. It bridges the gap between high-level human intent and verifiable software outcomes by enforcing structured execution, zero-ambient-authority security governance, and deterministic runtime verification.

---

## 2. The Operating Paradigm: Objective to Outcome

Every interaction in QUACK follows the deterministic execution lifecycle:

$$\text{Objective} \longrightarrow \text{Mission} \longrightarrow \text{Plan / Task Graph} \longrightarrow \text{Capabilities \& Tools} \longrightarrow \text{Execution + Evidence} \longrightarrow \text{Verification \& Review} \longrightarrow \text{Real Outcome}$$

1. **Objective**: High-level human or system intent entered via CLI, TUI, or Studio Web UI.
2. **Mission**: A durable, state-managed execution unit backed by a unique identifier, cryptographic signature, and SQLite fencing lease.
3. **Plan / Task Graph**: A dynamic Directed Acyclic Graph (DAG) decomposing the mission into ordered, executable subtasks with explicit dependencies.
4. **Capabilities & Tools**: Fine-grained, least-privilege capability grants authorizing tool actions across filesystem, process, network, git, and MCP domains.
5. **Execution + Evidence**: Step-by-step OODA execution generating structured telemetry, diff journals, and tamper-resistant audit logs.
6. **Verification & Review**: Independent runtime probes, automated test suites, typechecks, and linters verifying objective criteria rather than relying on LLM self-reporting.
7. **Real Outcome**: Production-ready code changes, deployed artifacts, or verified analytical reports.

---

## 3. Tri-Modal Interaction Engine

QUACK unifies three distinct operational modes within a single runtime kernel:

```
+-----------------------------------------------------------------------------------+
|                                TRI-MODAL ENGINE                                   |
|                                                                                   |
|  +---------------------+  +-------------------------+  +-----------------------+  |
|  |      CHAT MODE      |  |       AGENT MODE        |  |   QUACK WORKS MODE    |  |
|  |                     |  |                         |  |                       |  |
|  | - Read-Only Focus   |  | - Interactive Execution |  | - Autonomous Missions |  |
|  | - Instant Analysis  |  | - Human-in-the-Loop     |  | - Long-Running Tasks  |  |
|  | - No FS Mutation    |  | - Approval Prompts      |  | - SQLite Checkpoints  |  |
|  | - Fast Reasoning    |  | - Step-by-step Diffs    |  | - Crash Auto-Recovery |  |
|  +---------------------+  +-------------------------+  +-----------------------+  |
+-----------------------------------------------------------------------------------+
```

### 3.1 CHAT Mode
- **Purpose**: Fast exploratory querying, architecture consultation, code explanation, and workspace indexing.
- **Security Boundary**: Strictly read-only capabilities (`workspace.read`, `memory.read`, `model.query`). Mutating tools are disabled.
- **Latency Profile**: Sub-second streaming responses with zero disk mutation overhead.

### 3.2 AGENT Mode
- **Purpose**: Interactive software engineering, bug fixing, refactoring, and feature implementation.
- **Human-in-the-Loop**: Interactive capability approvals for medium/high-risk actions (`workspace.write`, `process.exec`, `git.commit`).
- **Feedback Loop**: Visual side-by-side diffs, real-time command output, and inline step acceptance.

### 3.3 QUACK WORKS Mode
- **Purpose**: Long-running, durable autonomous missions (e.g., full test suite generation, repository migration, multi-file security remediation).
- **Durability Guarantee**: State persisted to SQLite with fencing epochs and write leases. If the process terminates, QUACK resumes from the last validated checkpoint.
- **Background Execution**: Headless task daemon with real-time SSE telemetry streaming to CLI and Web UI.

---

## 4. Subsystem Topology & Component Map

```
+-----------------------------------------------------------------------------------+
|                             PRESENTATION LAYER (Clients)                          |
|    CLI & Interactive TUI (OpenCode Ergonomics)  |  Studio Web UI (Obsidian Theme) |
+-----------------------------------------+-----------------------------------------+
                                          |
                        [ Unified JSON-RPC / SSE API ]
                                          |
+-----------------------------------------v-----------------------------------------+
|                                CORE RUNTIME ENGINE                                |
|                                                                                   |
|  +-----------------------------+  +---------------------------------------------+  |
|  | Quack Instruction Engine    |  | Governed Model Runtime                      |  |
|  | - Delimiter Defense (P8)    |  | - Multi-Provider Dispatcher (Claude, Ollama)|  |
|  | - Trust Precedence Pipeline |  | - Secret Redaction & Token Budgeting        |  |
|  +-----------------------------+  +---------------------------------------------+  |
|                                                                                   |
|  +-----------------------------+  +---------------------------------------------+  |
|  | Autonomous Agent Loop (P11) |  | Mission State & DAG Scheduler (P14/P15)     |  |
|  | - OODA Execution Cycle      |  | - SQLite Lease & Epoch Fencing              |  |
|  | - Anti-Stall Safeguards     |  | - Crash Recovery & Approval Storage         |  |
|  +-----------------------------+  +---------------------------------------------+  |
|                                                                                   |
|  +-----------------------------+  +---------------------------------------------+  |
|  | Capability Broker (P12/P13) |  | Objective Verification Engine               |  |
|  | - Zero Ambient Authority    |  | - Test, AST, Lint, and Diff Probes          |  |
|  | - Path Containment Boundary |  | - Independent Outcome Certification         |  |
|  +-----------------------------+  +---------------------------------------------+  |
|                                                                                   |
|  +-----------------------------+  +---------------------------------------------+  |
|  | Memory OS & Knowledge Fabric|  | Extensibility & Plugins                     |  |
|  | - Semantic Vector Index     |  | - Model Context Protocol (MCP) Connector    |  |
|  | - Scope Isolation (P9)      |  | - Dynamic Skill Compiler                    |  |
|  +-----------------------------+  +---------------------------------------------+  |
+-----------------------------------------------------------------------------------+
```

---

## 5. Architectural Invariants

1. **Deterministic Containment**: No tool or provider executes outside the capability broker sandbox.
2. **Zero Ambient Authority**: All operations require explicit, cryptographic, or tokenized permission grants.
3. **Immutable Trust Layers**: Instruction composition enforces strict precedence where system policy cannot be overridden by user input, retrieved context, or tool output.
4. **Self-Claim Independence**: A task is never marked complete based on model assertion; completion requires independent verification probe validation.
5. **Durable Resilience**: Crashes during mission execution can always be resumed without data corruption or duplicate mutation.
