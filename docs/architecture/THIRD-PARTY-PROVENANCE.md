# Third-Party Provenance, Attribution & License Governance

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Open Source Compliance & Provenance Record  
**Target Project:** QUACK AI-Native Operating Environment

---

## 1. Overview & Compliance Statement

QUACK is developed under the MIT License. In synthesizing best-in-class open-source patterns from the developer tooling ecosystem, QUACK maintains strict license compliance, transparent code provenance, and clean-room architectural boundaries.

This document establishes the official attribution, origin mapping, and licensing audit for external architectures and dependencies referenced during the design and development of QUACK.

---

## 2. Analyzed Systems & Architectural Provenance

### 2.1 OpenCode (`opencode-2`)
- **Primary Domain**: Terminal Ergonomics, Interactive TUI, Streaming CLI, Command Palettes.
- **License**: MIT License / Apache 2.0.
- **Attribution Summary**:
  QUACK adapts OpenCode's concepts for terminal command streaming, ANSI widget layout, multi-tier spinner state indicators, and keyboard-driven interactive input pipelines. All TypeScript runtime modules within QUACK (`src/cli/`, `src/tui/`) are original implementations adhering to QUACK's typed event bus architecture and capability governance policies.

### 2.2 Hermes Agent (`hermes-agent-main`)
- **Primary Domain**: Autonomous OODA Agent Loop, Dynamic Goal Decomposition, Tool Execution Recovery.
- **License**: MIT License / Apache 2.0.
- **Attribution Summary**:
  QUACK incorporates Hermes-style autonomous execution loop patterns (Observe-Orient-Decide-Act), task dependency decomposition heuristics, and structured state serialization. These patterns are natively bound to QUACK's P12 capability broker and P14/P15 SQLite distributed lease engine to ensure secure, crash-safe execution.

---

## 3. Dependency Inventory & License Matrix

| Package / Component | License | Role in QUACK | Provenance / Repository |
|---|---|---|---|
| `@modelcontextprotocol/client` | MIT | MCP Client Connector | Official Model Context Protocol SDK |
| `@modelcontextprotocol/node` | MIT | MCP Transport Engine | Official Model Context Protocol SDK |
| `@modelcontextprotocol/server` | MIT | MCP Server Framework | Official Model Context Protocol SDK |
| `playwright-core` | Apache 2.0 | Browser Automation Driver | Microsoft Playwright |
| `@axe-core/playwright` | MPL 2.0 | Accessibility Auditing | Deque Systems |
| `typescript` | Apache 2.0 | Build & Type Checking | Microsoft TypeScript |
| `@types/node` | MIT | Node.js Type Definitions | DefinitelyTyped |

---

## 4. Clean-Room Architectural Boundaries

1. **Zero Unsandboxed Execution**: No third-party execution code runs with ambient authority. All external tool calls and shell operations route through `src/broker/` with explicit capability grants.
2. **Deterministic Governance**: External schemas (MCP tools, external skills) are strictly validated via Zod-style runtime schemas and sanitized against prompt injection delimiters (QIE P8 Invariants).
3. **Attribution Retention**: All original open-source notices, copyright headers, and license terms are preserved across all distribution bundles and documentation assets.
