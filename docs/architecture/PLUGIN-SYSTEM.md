# Plugin System & MCP Architecture Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Extensibility Specification  
**Conformance:** Model Context Protocol (MCP) v1.0 / P12 Capability Broker

---

## 1. Overview & Architecture

The QUACK Plugin System allows seamless integration with external tools, data sources, and services. It adopts the **Model Context Protocol (MCP)** as its core extensibility standard, augmented by QUACK's capability broker and sandboxed execution boundaries.

---

## 2. MCP Integration Architecture

```
+-----------------------------------------------------------------------------------+
|                                QUACK RUNTIME                                      |
|                                                                                   |
|  +-----------------------------+           +-----------------------------------+  |
|  |     Capability Broker       | <-------> |        MCP Client Manager         |  |
|  |   (Zero Ambient Authority)  |           |     (Discovery & Connection)      |  |
|  +-----------------------------+           +-----------------+-----------------+  |
+--------------------------------------------------------------|--------------------+
                                                               |
                                            [ Stdio / SSE Transport ]
                                                               |
+--------------------------------------------------------------v--------------------+
|                             EXTERNAL MCP SERVERS                                  |
|   +--------------------------+  +-------------------------+  +-----------------+  |
|   | Git / SCM Server         |  | Postgres / DB Server    |  | Custom Tools    |  |
|   +--------------------------+  +-------------------------+  +-----------------+  |
+-----------------------------------------------------------------------------------+
```

---

## 3. Capability Sandboxing for Plugins

Unlike standard MCP clients that expose all discovered tools directly to the model, QUACK places all external MCP tools behind the Capability Broker:
1. **Schema Validation**: Tool inputs and outputs are validated against JSON schema definitions before execution.
2. **Path & Network Containment**: File paths or URLs passed as arguments to MCP tools are verified against active capability grants.
3. **Approval Gating**: MCP tools marked with high-risk operations require interactive human confirmation or explicit policy pre-grants.

---

## 4. Plugin Lifecycle & Health Monitoring

1. **Discovery**: Scans workspace configuration (`.quack/plugins.json` / `.mcp/config.json`) for registered servers.
2. **Initialization**: Spawns isolated server processes over Stdio or connects via SSE with timeout guards.
3. **Heartbeat & Reconnect**: Monitors process health, automatically restarting unresponsive plugins without disrupting the main runtime loop.
