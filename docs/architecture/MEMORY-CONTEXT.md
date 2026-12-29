# Memory OS & Knowledge Fabric Specification

**Date:** September 2026  
**Document Version:** 1.0.0  
**Classification:** Subsystem Specification  
**Conformance:** P9 Memory Architecture & Knowledge Fabric

---

## 1. Overview & Core Mission

The QUACK Memory OS provides persistent, semantic, and structured knowledge management across missions, sessions, and workspaces. It transforms transient conversation logs into canonical, retrievable intelligence while maintaining strict scope isolation and bounded context size.

---

## 2. Memory Record Taxonomy

```
+-----------------------------------------------------------------------------------+
|                              MEMORY OS FABRIC                                     |
|                                                                                   |
|  +------------------+  +--------------------+  +-------------------------------+  |
|  | SEMANTIC MEMORY  |  | EPISODIC JOURNALS  |  |      PROCEDURAL SKILLS        |  |
|  |                  |  |                    |  |                               |  |
|  | - Architecture   |  | - Mission History  |  | - Reusable Workflow Patterns  |  |
|  | - Code Patterns  |  | - Action Traces    |  | - Domain Recipes              |  |
|  | - User Decisions |  | - Failure Post-    |  | - Verification Probes         |  |
|  | - Domain Facts   |  |   mortems          |  |                               |  |
|  +------------------+  +--------------------+  +-------------------------------+  |
+-----------------------------------------------------------------------------------+
```

---

## 3. Storage & Indexing Engine

1. **Content-Addressed Hashing**:
   Every memory item is keyed by a SHA-256 content hash, preventing duplicate storage and ensuring deterministic indexing.
2. **Hybrid Vector & Lexical Search**:
   Combines fast BM25 lexical token matching with local dense embeddings (or hash-based vector projections) for semantic similarity retrieval.
3. **Structured Metadata**:
   Each record tracks:
   - `id`: Unique record identifier.
   - `scope`: Workspace ID, mission ID, or global tenant ID.
   - `trust`: Provenance trust level (`TRUSTED_RUNTIME`, `USER_INPUT`, `RETRIEVED_CONTEXT`).
   - `timestamp`: ISO-8601 creation/update time.
   - `references`: Associated file paths, commit hashes, or task IDs.

---

## 4. Scope Isolation & Compaction

- **Multi-Tenant / Multi-Workspace Isolation**:
  Memories from Workspace $A$ cannot be leaked or queried by Workspace $B$ unless explicitly marked as `GLOBAL_REFERENCE`.
- **Bounded Context Compaction**:
  When total memory size exceeds token allocation limits in the instruction composer, the Memory OS executes hierarchical summarization and semantic deduplication to ensure context limits are respected without data loss.
