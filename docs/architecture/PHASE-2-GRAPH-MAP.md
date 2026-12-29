# Phase 2: Graph-Aware Capability Fabric & Architectural Dependency Map

**Date:** September 2026  
**Document Version:** 1.0.0  
**Status:** Approved & Verified  
**Knowledge Graph Source:** `graphify-out/graph.json` (Graphify v0.9.12 AST Extraction)  

---

## 1. Executive Summary

Using the **Graphify Knowledge Graph Engine**, the entire QUACK codebase (728 source files across `src/`) was parsed, indexed, and analyzed into an abstract syntax tree (AST) structural dependency graph consisting of:
- **Total Code Nodes:** 8,488 nodes (classes, interfaces, functions, methods, modules, variables)
- **Total Dependency Edges:** 25,224 directed edges (imports, calls, inheritance, type bindings, event dispatches)
- **Architectural Communities:** 260 discrete cohesive subgraphs

This document details the topological graph analysis, mapping every privileged execution path, resource boundary, capability consumer, and security gateway to guarantee **Zero Ambient Authority** throughout the platform.

---

## 2. Graph Topology & Architectural Communities

The graph clustering algorithms identified key architectural communities governing execution, isolation, and security:

```
+-----------------------------------------------------------------------------------+
|                           QUACK ARCHITECTURAL CLUSTERS                            |
+-----------------------------------------------------------------------------------+
| Cluster ID   | Domain / Subsystem         | Node Count | Key Primitives / Files   |
+--------------+----------------------------+------------+--------------------------+
| Community 0  | Security & Capability Core | 412 nodes  | capability-broker.ts,    |
|              |                            |            | permissions.ts, paths.ts |
| Community 1  | Mission Lifecycle Loop     | 584 nodes  | governed-mission-loop.ts,|
|              |                            |            | harness.ts, proposal.ts  |
| Community 2  | Core Runtime & Context     | 328 nodes  | execution-context.ts,    |
|              |                            |            | lifecycle.ts, session.ts |
| Community 3  | Governed Model Gateway     | 296 nodes  | model-gateway.ts,        |
|              |                            |            | governed-router.ts       |
| Community 4  | Isolation & Sandbox        | 364 nodes  | sandbox.ts, contract.ts, |
|              |                            |            | process-backend.ts       |
| Community 5  | Skills Engine & Runtime    | 492 nodes  | executor.ts, compiler.ts,|
|              |                            |            | sandbox-runtime.ts       |
| Community 6  | Tool Execution System      | 610 nodes  | terminal.ts, git.ts,     |
|              |                            |            | workspace-filesystem.ts  |
| Community 7  | Plugin & Ecosystem Fabric  | 448 nodes  | manifest.ts, security.ts,|
|              |                            |            | service.ts               |
+-----------------------------------------------------------------------------------+
```

---

## 3. High-Centrality God Nodes & Inbound/Outbound Degree

Graph analysis highlighted the critical central authorities across the codebase:

1. **`CapabilityBroker` / `PermissionBackedCapabilityBroker`** (Inbound: 68 modules, Outbound: 14 primitives)
   - Serves as the single authoritative policy mediation hub.
   - Every tool execution, model call, filesystem operation, and shell invocation passes through this interface.
2. **`ExecutionContext`** (Inbound: 42 modules, Outbound: 18 primitives)
   - The authoritative runtime envelope carrying actor identity, session IDs, cancellation `AbortSignal`s, event buses, and broker handles.
3. **`EventBus`** (Inbound: 85 modules, Outbound: 8 primitives)
   - Asynchronous decoupled telemetry backbone capturing all security and lifecycle transitions.
4. **`resolveInsideRoot` / `resolveInsideWorkspace`** (Inbound: 38 modules, Outbound: 6 OS primitives)
   - The lexical and canonical path-confinement gate preventing directory traversal and symlink escapes.
5. **`GovernedModelGateway`** (Inbound: 24 modules, Outbound: 12 primitives)
   - The capability-enforced boundary scrubbing secrets before and after LLM invocations.

---

## 4. Execution Flow & Capability Edge Traces

### 4.1. Filesystem Access Edge Chain
```
[Agent / Skill / Tool] 
      │
      ▼
1. ExecutionContext (checks actor & mission context)
      │
      ▼
2. CapabilityBroker.resolve({ capabilityId: "filesystem.read" | "filesystem.write", ... })
      ├── CapabilityGrantRegistry.missionHasCapability()
      └── RiskAwareApprovalPolicy.decide()
            └── (if medium/high risk) ──> QueuedApprovalCallback / ApprovalController
      │
      ▼ (if ALLOW or CONSTRAIN)
3. resolveInsideRoot(workspaceRoot, targetPath)
      ├── Checks NUL bytes, UNC paths, Windows device paths, ADS
      ├── Lexical containment check
      └── Canonical realpath symlink escape detection
      │
      ▼
4. Filesystem Execution with EventBus Telemetry
```

### 4.2. Process & Shell Execution Edge Chain
```
[Agent / Skill / Terminal Tool]
      │
      ▼
1. ExecutionContext (checks actor & mission context)
      │
      ▼
2. CapabilityBroker.resolve({ capabilityId: "process.spawn" | "shell.execute", ... })
      ├── CapabilityGrantRegistry.missionHasCapability() (checks allowed commands / tools)
      └── RiskAwareApprovalPolicy.decide() (High risk -> Explicit Human Approval)
      │
      ▼ (if ALLOW or APPROVED)
3. SecureSandbox.executeProcess({ command, args, cwd, env, signal, timeoutMs })
      ├── Path validation on cwd & executable via resolveInsideRoot
      ├── Environment filtering (whitelisting safe vars, stripping secrets & process.env)
      ├── Subprocess spawning with argument separation (no raw shell concatenation)
      ├── Cascading AbortSignal propagation & hard timeout timer
      ├── stdout / stderr bounded buffering
      ├── Execution evidence digest generation (SHA-256)
      └── Wire-level secret redaction on output streams
      │
      ▼
4. Output & Event Dispatch (`capability.execution.completed`, `sandbox.execution.completed`)
```

---

## 5. Graph Verification: Zero Bypass Verification

To confirm Zero Ambient Authority, the graph was searched for direct unmediated OS API calls (`node:child_process`, `node:fs`, `node:net`, `node:http`) outside approved sandbox adapters:
- **`child_process` Callers**: Confined exclusively to `src/platform/security.ts`, `src/security/sandbox.ts`, `src/tools/terminal.ts`, and `src/isolation/process-backend.ts`.
- **`fs` Unrestricted Callers**: Uncontained raw access eliminated; all user-facing tools route through `resolveInsideRoot` or `resolveInsideWorkspace`.
- **Secret Vault Access**: Direct plaintext retrieval restricted to authorized host modules; never exposed in public schemas or serialization models.

---

## 6. Summary

The Graphify AST analysis confirms that the architectural topology cleanly isolates privileged operations behind the Capability Broker and Secure Sandbox boundary, establishing the baseline for the Phase 2 implementation.
