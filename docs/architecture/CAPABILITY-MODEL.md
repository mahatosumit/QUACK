# Capability Model & Security Governance Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Security Architecture Specification  
**Conformance:** P12 Capability Broker, P13 Isolated Process Execution

---

## 1. Zero Ambient Authority Principle

In QUACK, no subsystem, agent, or tool possesses ambient authority. Access to system resources (filesystem, child processes, networks, environment variables, models, MCP servers) requires an explicit, unforgeable **Capability Grant**.

---

## 2. Risk Tiers & Authorization Matrix

Every capability is assigned a formal risk tier governing its approval policy:

| Risk Tier | Policy | Examples | Approval Requirement |
|---|---|---|---|
| **`READ_ONLY`** | Safe, idempotent inspection | `workspace.read`, `memory.read`, `git.status` | Pre-authorized in all modes |
| **`LOW`** | Local, non-destructive mutation | `memory.write`, `cache.write` | Pre-authorized in Agent/Works |
| **`MEDIUM`** | Workspace file modifications | `workspace.write`, `git.add`, `git.commit` | Interactive prompt in Agent mode; pre-authorized in Quack Works |
| **`HIGH`** | Process execution, network calls | `process.exec`, `network.http`, `mcp.invoke` | Interactive confirmation with parameter display |
| **`DESTRUCTIVE`** | Permanent deletion, force-push | `workspace.delete_tree`, `git.push_force` | Strict explicit confirmation required |

---

## 3. Path Containment & Symlink Defense

The Capability Broker enforces strict filesystem containment boundaries:
1. **Canonical Root Resolution**:
   All paths are resolved to their canonical, normalized real paths before verification.
2. **Workspace Jail Enforcement**:
   Operations attempting to write or read outside the designated `workspaceRoot` or `dataDir` are immediately rejected with `ACCESS_VIOLATION_CONTAINMENT`.
3. **Symlink & Hardlink Breakout Defense**:
   Traversing symlinks that resolve outside the workspace root is blocked by default unless explicitly granted an out-of-tree path capability.

---

## 4. Isolated Process Execution (P13)

When executing shell commands or compilers (`process.exec`):
- **Environment Scrubbing**: Sensitive environment variables (AWS keys, OpenAI tokens, SSH keys) are stripped from child processes unless explicitly whitelisted.
- **Process Group Sandboxing**: Child processes run in isolated process groups with strict memory and execution time limits.
- **Output Truncation & Redaction**: Stdout and stderr streams are capped and scrubbed for secrets before reaching agent context or telemetry streams.
