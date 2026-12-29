# Phase 2: Performance Baseline

**Date:** September 2026  
**Document Version:** 1.0.0  
**Status:** Approved & Verified  

---

## Test Suite Baseline

| Metric | Value |
|---|---|
| Test Suites | 179 |
| Total Tests | 2,295 |
| Passing | 2,292 |
| Failing | **0** |
| Skipped (pre-existing) | 3 |
| Adversarial Tests Added (Phase 2) | 28 |

---

## New Phase 2 Files

| File | Purpose |
|---|---|
| `src/security/sandbox.ts` | `SecureSandbox` — mediated subprocess execution, 7 invariants enforced |
| `src/security/index.ts` | Barrel export of all security fabric primitives |
| `src/security/phase2-adversarial-security.test.ts` | 28 adversarial tests covering all 12 Security Invariants |

---

## SecureSandbox Execution Overhead

Workspace-violation path (synchronous, no subprocess spawned): **< 2 ms**  
Evidence record generation (SHA-256 + `createExecutionEvidence`): **< 1 ms**  
All 28 adversarial tests: **130 ms total wall clock**

---

## TypeScript Compilation

`npx tsc --noEmit`: **0 errors** across all 3 new files and all modifications to `capability-broker.ts`.
