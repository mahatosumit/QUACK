# QUACK Fusion Architecture & Forensic Audit Report

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Architecture Specification & Forensic Baseline  
**Scope:** `quack-current-worktree`, `opencode-2`, `hermes-agent-main`, `UI.jpeg`

---

## Executive Summary

QUACK is an open-source, AI-native operating environment built on the foundational principles: **"Think. Build. Achieve."**, **"Your AI-native Operating Environment"**, and **"More Context. Better Reasoning. Real Outcomes."**

This document delivers a forensic comparison and architectural fusion analysis across four core assets:
1. **QUACK Core Runtime (`quack-current-worktree`)**: The capability-governed, verified execution kernel featuring strict immutable trust layers (P8–P15), SQLite distributed leases, mission state machines, cryptographic approval tracking, and deterministic verification probes.
2. **OpenCode Engine (`opencode-2`)**: Best-in-class terminal ergonomics, real-time command streaming, prompt routing, multi-tier interactive CLI/TUI UX, and modular server-client communication protocols.
3. **Hermes Agent (`hermes-agent-main`)**: Deep autonomous multi-step execution loop, OODA (Observe-Orient-Decide-Act) cycles, plan DAG decomposition, execution journal recovery, and autonomous tool workflows.
4. **QUACK Visual Design (`UI.jpeg`)**: The obsidian dark mode aesthetic, glowing emerald/cyan QUACK emblem, collapsible project/mission navigation tree, model selector, project attachment drawer, and tri-modal operational switcher (`Agent`, `Chat`, `Quack Works`).

---

## 1. Forensic Analysis of `quack-current-worktree`

### 1.1 Architecture & Core Strengths
- **Capability Broker & Security Model (P12/P13)**: Zero ambient authority. Every sensitive operation (filesystem I/O, process execution, git mutation, network access, MCP calls, browser control) requires explicit capability tokens, path containment enforcement, argument shape validation, and policy checks.
- **Quack Instruction Engine (QIE - P8)**: Composed instructions with strict immutable trust precedence:
  $$\text{SYSTEM\_POLICY} > \text{TRUSTED\_RUNTIME} > \text{USER\_INPUT} > \text{SKILL} > \text{MEMORY} > \text{RETRIEVED\_CONTEXT} > \text{TOOL\_OUTPUT}$$
  Deliberately prevents prompt injection, delimiter breakout, and untrusted payload privilege escalation across Invariants A through O.
- **Autonomous Governed Agent Loop (P11)**: OODA lifecycle (`OBSERVE` $\rightarrow$ `ORIENT` $\rightarrow$ `DECIDE` $\rightarrow$ `ACT`) with built-in stall detection (anti-oscillation, loop detection, repetitive action suppression) and strict resource budget fences (step count, token limits, model timeout, wall-clock limits).
- **Mission State Machine & Lease Recovery (P14/P15)**: Strict state transitions (`CREATED` $\rightarrow$ `PLANNING` $\rightarrow$ `PLANNED` $\rightarrow$ `EXECUTING` $\rightarrow$ `VERIFYING` $\rightarrow$ `FINALIZING` $\rightarrow$ `COMPLETED` / `FAILED` / `CANCELLED`). Uses SQLite fencing epochs and write leases to guarantee at-most-once execution across process restarts and system crashes.
- **Objective Verification Engine**: Strict separation of model self-claims ("I fixed the issue") from independent runtime verification probes (test suite execution, AST/typecheck validation, linter checks, diff inspection).
- **Memory OS & Knowledge Fabric (P9)**: Canonical semantic memory records, content-addressed vector embeddings, and namespace isolation preventing cross-tenant and cross-mission pollution.

### 1.2 Gaps Identified for Fusion
- **Terminal & CLI Ergonomics**: The current CLI is functional but lacks OpenCode's rich streaming widgets, interactive multi-line prompt editing, command auto-completion, status spinners, and keyboard shortcuts.
- **TUI & Web Unification**: The Web Dashboard and CLI currently use separate rendering pipelines. They must share a single state store and real-time SSE stream model.
- **Tool Catalog Breadth**: While core filesystem and git tools are rigorous, developer-friendly actions (LSP navigation, AST refactoring, web search, MCP plug-and-play) need clean unified exposure across all three operational modes.

---

## 2. Forensic Analysis of `opencode-2`

### 2.1 Architecture & Key Capabilities
- **Interactive Terminal UI**: High-framerate terminal streaming, box-drawing widgets, progress spinners, live diff views, and ANSI-colored Markdown rendering.
- **Command & Input Routing**: Dynamic command palette (`/help`, `/mode`, `/diff`, `/clear`, `/checkpoint`), multi-modal input parsing, and context attachment shortcuts.
- **Client-Server Separation**: Lightweight CLI frontend communicating over HTTP/SSE and WebSockets to a local runtime daemon.

### 2.2 Integration into QUACK
- Adopt OpenCode's streaming UI patterns into QUACK's `src/cli/` while wiring them directly into QUACK's `QuackEventBus` and `GovernedModelRuntime`.
- Enhance terminal session management to support QUACK's three interaction modes: `CHAT`, `AGENT`, and `QUACK WORKS`.

---

## 3. Forensic Analysis of `hermes-agent-main`

### 3.1 Architecture & Key Capabilities
- **OODA Task Loop**: Systematic decomposition of complex multi-goal missions into dynamic dependency graphs.
- **Tool Workflow Chaining**: Autonomous parameter synthesis, tool output inspection, intermediate error recovery, and iterative plan adjustment.
- **State Serialization**: Checkpointing step inputs, outputs, tool invocations, and environment snapshots to disk.

### 3.2 Integration into QUACK
- Merge Hermes' flexible task decomposition heuristics into QUACK's `ExecutiveBrain` and `TaskGraphEngine`.
- Enforce QUACK's P12 capability broker and P13 isolated process backends on all Hermes-style autonomous tool invocations to eliminate unsandboxed execution risks.

---

## 4. Visual & UI/UX Forensics (`UI.jpeg`)

### 4.1 Design Language & Aesthetic Tokens
- **Theme**: Obsidian deep dark mode (`#0B0D13` background, `#141824` surface cards, `#1E2438` borders).
- **Emblem**: Glowing emerald / cyan QUACK duck emblem with neon rim glow (`#00F5A0` / `#00D8F6`).
- **Typography**: Clean monospace header font paired with modern sans-serif body (`Inter`, `JetBrains Mono`).

### 4.2 Layout & Navigation Hierarchy
1. **Top Header**:
   - Left: QUACK Logo + Branding ("QUACK — AI-native Operating Environment").
   - Center: Tri-Modal Switcher (`Agent` | `Chat` | `Quack Works`).
   - Right: Model Selector (`Claude 3.7 Sonnet`, `Claude 3.5 Sonnet`, `Ollama / Local`, `DeepSeek R1`), Status Indicator (Latency, Token Usage, Connection Health), Settings toggle.
2. **Left Sidebar**:
   - Workspace file tree & project explorer.
   - Mission History & Active DAG graph view.
   - Memory & Context inspector.
   - Capabilities & Active Grants manager.
3. **Center Main Viewport**:
   - Real-time conversation & streaming thought stream.
   - Collapsible Plan / Execution DAG canvas.
   - Rich Markdown code blocks with inline action buttons (Apply, Diff, Test).
4. **Right Context Panel**:
   - Active Mission Status & Step Progress.
   - Objective Verification Probe status (Pass / Fail / Pending).
   - Artifact preview (Diff Viewer, Terminal Output, Browser Preview).
5. **Bottom Composer**:
   - Multi-line expanding prompt input.
   - Context attachment drawer (`@file`, `@symbol`, `@memory`, `@tool`).
   - Execution control buttons (Run, Step, Pause, Abort).

---

## 5. Unified Target Architecture

```
+-----------------------------------------------------------------------------------+
|                            QUACK CLIENT EXPERIENCES                               |
|   +------------------------------------+   +----------------------------------+   |
|   |  CLI & TUI (OpenCode-Class UX)     |   |  Studio Web UI (UI.jpeg Spec)    |   |
|   |  Streaming, Spinners, Live Diffs   |   |  Obsidian Theme, DAG, Traces     |   |
|   +------------------------------------+   +----------------------------------+   |
+------------------------------------------+----------------------------------------+
                                           |
                                [ HTTP / SSE / Events ]
                                           |
+------------------------------------------v----------------------------------------+
|                              QUACK OPERATING RUNTIME                              |
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                       TRI-MODAL INTERACTION ENGINE                        |   |
|   |   - CHAT MODE        : Fast reasoning & interactive assistance (Read-Only)|   |
|   |   - AGENT MODE       : Interactive task execution with human-in-the-loop  |   |
|   |   - QUACK WORKS MODE : Long-running, durable autonomous mission execution |   |
|   +---------------------------------------------------------------------------+   |
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                    QUACK INSTRUCTION ENGINE (QIE - P8)                    |   |
|   |   Immutable Precedence: POLICY > RUNTIME > USER > SKILL > MEMORY > TOOL   |   |
|   |   Delimiter Defense, Admission Firewall, Token Budgeting                  |   |
|   +---------------------------------------------------------------------------+   |
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                  AUTONOMOUS GOVERNED AGENT LOOP (P11)                     |   |
|   |   OODA Cycle (Observe -> Orient -> Decide -> Act)                         |   |
|   |   Anti-Stall & Anti-Oscillation Guards, Resource Limit Enforcement        |   |
|   +---------------------------------------------------------------------------+   |
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                   MISSION ENGINE & GRAPH SCHEDULER (P14/P15)              |   |
|   |   DAG Task Decomposition, SQLite Distributed Lease, Crash Recovery        |   |
|   +---------------------------------------------------------------------------+   |
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                  CAPABILITY BROKER & SECURITY GOVERNANCE (P12/P13)        |   |
|   |   Zero Ambient Authority, Risk Tiers, Path Containment, Isolated Procs    |   |
|   +---------------------------------------------------------------------------+   |
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                       OBJECTIVE VERIFICATION ENGINE                       |   |
|   |   Runtime Probes, AST/Typecheck Validation, Test Suites, Diff Verification|   |
|   +---------------------------------------------------------------------------+   |
|                                                                                   |
|   +---------------------------------------------------------------------------+   |
|   |                       MEMORY OS & KNOWLEDGE FABRIC (P9)                   |   |
|   |   Semantic Records, Hash Embeddings, Context Namespaces                   |   |
|   +---------------------------------------------------------------------------+   |
+-----------------------------------------------------------------------------------+
```

---

## 6. Gap Matrix & Execution Road Map

| Functional Subsystem | Current QUACK State | Target Fusion State | Implementation Plan |
|---|---|---|---|
| **CLI & Terminal** | Functional basic CLI | OpenCode-grade TUI, interactive menus, streaming diffs | Phase 6 |
| **Studio Web UI** | Basic HTML/JS Control Room | Obsidian Dark Theme, tri-mode switcher, real-time DAG | Phase 7 |
| **Agent Execution Loop** | Governed single-step loop | Multi-turn OODA autonomous execution loop | Phase 3 |
| **Mission State Engine** | SQLite lease state machine | Full DAG dependency execution with auto-resume | Phase 4 |
| **Capability Governance** | P12/P13 Broker & Isolated Procs | Unified tool capability registry + MCP integration | Phase 2 & 8 |
| **Memory & Context** | Semantic Memory Store | Unified memory graph, cross-session recall | Phase 5 |
| **Verification Engine** | Probe contracts & test checks | Multi-tier automated outcome verifier | Phase 1 & 9 |

---

## 7. Conclusion

QUACK's core security model, execution governance (P8–P15), and test coverage provide an industry-leading foundation. Fusing OpenCode's polished terminal interface and Hermes' autonomous task loop into QUACK's governed runtime creates an unmatched, production-ready AI operating environment.
