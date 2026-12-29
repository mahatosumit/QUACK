# Skill System & Compilation Pipeline Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Extensibility & Knowledge Specification  
**Conformance:** P8.4 Skill Compilation Pipeline, P12 Capability Broker

---

## 1. Overview & Architecture

In QUACK, **Skills** represent encapsulated, specialized reasoning strategies and domain workflows. A skill packages domain instructions, required capability grants, prompt templates, and objective verification criteria into a reusable, versioned artifact.

---

## 2. Skill Package Structure

A QUACK skill is defined via standard Markdown with YAML frontmatter or structured JSON:

```markdown
---
id: skill.ts-refactor
version: 1.0.0
name: TypeScript AST Refactor
description: Automated type-safe refactoring and migration skill
trustLevel: TRUSTED_RUNTIME
requiredCapabilities:
  - workspace.read
  - workspace.write
  - process.exec
verificationProbes:
  - probe: typecheck
    command: npm run typecheck
---

# Instruction Template
When refactoring TypeScript files:
1. Parse AST to identify target symbols.
2. Apply minimum-viable diffs preserving existing comment density.
3. Validate exports and type contracts using compiler probes.
```

---

## 3. Skill Compilation & Injection Pipeline (P8.4)

```
+--------------------+      +----------------------+      +----------------------+
| Raw Skill Document | ---> | Validation & Parsing | ---> | Capability Mapping   |
+--------------------+      +----------------------+      +----------+-----------+
                                                                     |
                                                                     v
+--------------------+      +----------------------+      +----------------------+
| Composed Prompt    | <--- | Budget Allocation    | <--- | Trust Level Binding  |
+--------------------+      +----------------------+      +----------------------+
```

1. **Validation & Parsing**: Validates frontmatter schema, checks version compatibility, and parses instruction bodies.
2. **Capability Mapping**: Identifies required tool capabilities and requests grant validation from the Capability Broker.
3. **Trust Level Binding**: Injects skill instructions into the Quack Instruction Engine (QIE) at the appropriate trust tier (`SKILL` tier below `USER_INPUT` and above `MEMORY`).
4. **Budget Allocation**: Computes token overhead and trims/compacts skill templates to fit within the mission's active prompt budget.
