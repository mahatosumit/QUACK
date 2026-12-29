# Security Architecture & Threat Model Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Security Baseline  
**Conformance:** P8 Quack Instruction Engine (QIE), P12 Capability Broker

---

## 1. Threat Model & Adversarial Landscape

AI-native operating environments face unique attack vectors beyond traditional software systems:
1. **Indirect Prompt Injection**: Untrusted data (web pages, git repositories, compiler error messages, third-party files) containing adversarial instructions to override agent goals.
2. **Delimiter Breakout & Framing Attacks**: Payloads mimicking internal system delimiters (`<system>`, `---BEGIN PROMPT---`, `[POLICY]`) to elevate privilege.
3. **Tool Execution Hijacking**: Exploiting agent tool access to execute arbitrary commands, exfiltrate environment secrets, or bypass approval gates.
4. **Data Exfiltration**: Leaking workspace secrets (API keys, credentials, proprietary source code) into model context or outbound network requests.

---

## 2. Quack Instruction Engine (QIE - P8)

QUACK mitigates prompt injection through an immutable **Trust Precedence Hierarchy**:

$$\text{SYSTEM\_POLICY} > \text{TRUSTED\_RUNTIME} > \text{USER\_INPUT} > \text{SKILL} > \text{MEMORY} > \text{RETRIEVED\_CONTEXT} > \text{TOOL\_OUTPUT}$$

### 2.1 Delimiter Defense Invariants (A–O)
- **Invariant A (Strict Layer Isolation)**: Each instruction layer is enveloped in nonces and cryptographic delimiters. Lower-trust content cannot declare higher-trust headers.
- **Invariant B (Payload Neutralization)**: Delimiters occurring within untrusted inputs (`TOOL_OUTPUT`, `RETRIEVED_CONTEXT`) are automatically escaped or replaced with neutral Unicode representations.
- **Invariant C (Admission Firewall)**: Incoming prompts are screened against heuristic and structural anomaly detectors before reaching the model runtime.
- **Invariant D (Deterministic Digest Verification)**: Any mutation to system policy or composed prompts invalidates the plan signature and triggers immediate dispatch rejection.

---

## 3. Secret Redaction Pipeline

QUACK enforces defense-in-depth secret redaction:
- **Wire Redaction**: Outbound model requests and incoming SSE streams are parsed by regex and entropy scanners to redact API keys (`sk-[a-zA-Z0-9]{20,}`), Bearer tokens, private keys (`-----BEGIN PRIVATE KEY-----`), and environment variables.
- **Event Bus Redaction**: All payloads emitted across `QuackEventBus` are sanitized before reaching subscribers, websockets, or UI clients.
- **Storage Redaction**: Checkpoints, step journals, and error logs stored in SQLite or filesystem caches are scrubbed of sensitive credentials.

---

## 4. Cryptographic Approval Signatures

High-risk and destructive capability grants require cryptographic approval tracking:
- When a human or policy approves an action, an approval token is signed using the session's private key.
- The capability broker verifies the signature and parameters against the approval token before allowing tool dispatch.
- Approvals are single-use, non-transferable, and time-bounded.
