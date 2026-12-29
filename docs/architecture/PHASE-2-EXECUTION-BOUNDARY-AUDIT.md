# Phase 2: Execution Boundary & Threat Model Audit

**Date:** September 2026  
**Document Version:** 1.0.0  
**Status:** Approved & Verified  
**Scope:** Complete privileged execution boundary audit across QUACK Phase 2  

---

## 1. Executive Summary

This audit establishes the formal boundary definitions, threat models, and mitigation mechanisms across all ten (10) execution surfaces of the QUACK platform:
1. Workspace & Filesystem IO
2. Subprocess & Shell Execution
3. Outbound Network & HTTP
4. Secret & Credential Access
5. AI Model Provider Invocations
6. Model-Generated Text Non-Authority
7. MCP Tool Connectors
8. Plugin Lifecycle & Execution
9. Skill Compilation & Sandbox Isolation
10. Web & CLI Human Approval Boundaries

Every boundary operates under **Zero Ambient Authority (P12/P13)**: components possess zero inherent execution permissions and must acquire explicit, scoped capability grants mediated by the `CapabilityBroker`.

---

## 2. Boundary-by-Boundary Audit Matrix

| Boundary # | Execution Surface | Threat Vectors & Attack Modes | Mitigation Architecture & Controls | Verification Status |
|---|---|---|---|---|
| **1** | **Workspace & Filesystem** | `../` path traversal, Windows drive letter escape (`C:` vs `D:`), UNC paths (`\\server\share`), Device paths (`\\.\`, `\\?\`), Alternate Data Streams (`file:stream`), symlink/junction breakout. | Lexical & canonical containment via `resolveInsideRoot()`. Rejects NUL bytes, ADS colons, UNC/device prefixes, and non-contained symlinks. | **ENFORCED** |
| **2** | **Subprocess & Shell** | Shell command injection (`&&`, `;`, `\|`, backticks), argument hijacking, hung child processes, resource exhaustion, runaway processes. | Argument-separated subprocess execution via `SecureSandbox`. Strict working directory confinement, execution timeout timers, cascading `AbortSignal` listeners, stdout/stderr byte bounding. | **ENFORCED** |
| **3** | **Network & Outbound HTTP** | SSRF against cloud metadata (`169.254.169.254`), private IP exfiltration (`10.0.0.0/8`, `127.0.0.1`, `localhost`), DNS rebinding, unauthorized external hosts. | Host allow-list evaluation in `NetworkPolicy` / `CapabilityBroker`. Private IP & loopback blocking by default for untrusted actors. | **ENFORCED** |
| **4** | **Secrets & Credentials** | Secret leakage in logs/telemetry, process environment variable dumping (`process.env`), error stack trace exposure, prompt leakage. | `SecretVault` with isolated metadata; `redactSecrets()` wire scrubber; environment whitelisting stripping unapproved environment variables before execution. | **ENFORCED** |
| **5** | **Model Provider Invocations** | Cost explosion, unauthorized provider routing, prompt injection credential theft. | Capability requirement `provider.invoke` / `permission.provider.invoke` evaluated at `GovernedModelGateway` before prompt dispatch. | **ENFORCED** |
| **6** | **Model Text Non-Authority** | Hallucinated or prompt-injected instructions claiming system privileges or asking to bypass approvals. | Strict non-authority principle: Model output is pure data; all execution actions require structured proposal parsing, grant matching, and policy checks. | **ENFORCED** |
| **7** | **MCP Tool Connectors** | Malicious MCP servers executing arbitrary host commands or reading outside workspace. | MCP tools execute through `CapabilityBroker` with `mcp.execute` capabilities and sandbox parameter verification. | **ENFORCED** |
| **8** | **Plugin System** | Malicious third-party plugins tampering with runtime internals or escalating privileges. | Plugin installation requires explicit `plugin.install` high-risk permission; plugin execution runs in isolated sandbox contexts. | **ENFORCED** |
| **9** | **Skills Runtime** | Untrusted skill scripts executing harmful code or modifying core configuration. | Skill compilation into AST graphs; runtime execution bounded by skill-specific capability grants derived from parent missions. | **ENFORCED** |
| **10** | **Approval Boundary** | Prompt-spoofed approvals, replay attacks, race conditions, approvals after grant expiration. | Queued approval controller binding approval requests to cryptographic request IDs, specific capabilities, targets, deadlines, and actors. Fails closed on expiry. | **ENFORCED** |

---

## 3. The 12 Security Invariants

The Phase 2 architecture strictly enforces twelve formal security invariants:

1. **Invariant 1: Zero Ambient Authority**  
   No module may perform I/O, execute commands, or access network/secrets without an explicit `CapabilityRequest` authorized by `CapabilityBroker`.
2. **Invariant 2: Workspace Confinement**  
   Every filesystem access must resolve strictly inside the authorized workspace root without traversal, device, UNC, or symlink escapes.
3. **Invariant 3: Process & Argument Separation**  
   All subprocess executions must pass discrete argument vectors (`argv`) rather than concatenated shell strings, unless explicitly authorized under mediated shell execution.
4. **Invariant 4: Execution Resource & Time Bounds**  
   Every process execution must have a finite timeout, bounded output buffers, and memory/process ceilings.
5. **Invariant 5: Cascading Cancellation**  
   Aborting a root or parent execution context must instantaneously trigger SIGTERM/SIGKILL down the entire child process tree.
6. **Invariant 6: Wire-Level Secret Redaction**  
   All output streams, error messages, and telemetry payloads must pass through secret redaction before emission or storage.
7. **Invariant 7: Explicit Human Approval for High-Risk Actions**  
   Destructive actions (`filesystem.delete`, `git.write`, `terminal.execute`, `secrets.write`, `plugin.install`) must enter `REQUIRE_APPROVAL` state unless explicitly auto-approved by human operator policy.
8. **Invariant 8: Monotonic Expiration & Invalidation**  
   Capability grants and approval tokens must enforce strict monotonic timestamp expiration; expired tokens fail closed immediately.
9. **Invariant 9: Least-Privilege Grant Derivation**  
   A derived child grant can never widen permissions, extend expiration, or broaden resource scopes beyond its parent grant.
10. **Invariant 10: Model Output Non-Authority**  
    Text generated by AI models is untrusted data and can never directly authorize, elevate, or bypass capability broker checks.
11. **Invariant 11: Cryptographic Evidence Generation**  
    Every privileged execution must generate a SHA-256 verifiable execution evidence record capturing request, actor, target, digest, exit code, and timestamps.
12. **Invariant 12: Deterministic Policy Evaluation**  
    Policy decisions must be fully deterministic and return standardized decision outcomes (`ALLOW`, `DENY`, `REQUIRE_APPROVAL`, `CONSTRAIN`, `TIMEOUT`).

---

## 4. Conclusion

This audit provides the formal specification against which the Phase 2 Capability Fabric and Secure Sandbox are implemented and tested.
