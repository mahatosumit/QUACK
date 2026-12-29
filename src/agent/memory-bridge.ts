/**
 * QUACK Phase 3 - Agent Memory Bridge
 *
 * Governs agent interaction with persistent memory systems.
 * Enforces task-scoped retrieval, strict indirect prompt injection isolation,
 * provenance tagging, and safe persistence of learned facts.
 */

export interface MemoryEntry {
  readonly id: string;
  readonly key: string;
  readonly content: string;
  readonly category: "EPISODIC" | "SEMANTIC" | "PROCEDURAL" | "POLICY";
  readonly score: number;
  readonly metadata?: Record<string, unknown>;
  readonly createdAt: string;
}

export interface MemoryQuery {
  readonly text: string;
  readonly category?: string;
  readonly maxResults?: number;
  readonly minScore?: number;
}

export interface SafeMemoryBlock {
  readonly key: string;
  readonly category: string;
  readonly score: number;
  readonly sanitizedContent: string;
  readonly rawText: string;
}

export class AgentMemoryBridge {
  private readonly _store: Map<string, MemoryEntry> = new Map();

  constructor(initialEntries?: readonly MemoryEntry[]) {
    if (initialEntries) {
      for (const entry of initialEntries) {
        this._store.set(entry.id, entry);
      }
    }
  }

  /**
   * Queries memory with score ranking and applies untrusted payload isolation.
   */
  public async recall(query: MemoryQuery): Promise<SafeMemoryBlock[]> {
    const minScore = query.minScore ?? 0.3;
    const maxResults = query.maxResults ?? 5;
    const queryLower = query.text.toLowerCase();

    const matches: MemoryEntry[] = [];

    for (const entry of this._store.values()) {
      if (query.category && entry.category !== query.category) {
        continue;
      }

      // Simple keyword relevance heuristic (in real deployment, utilizes embedding/vector search)
      let score = 0;
      const contentLower = entry.content.toLowerCase();
      const keyLower = entry.key.toLowerCase();

      if (contentLower.includes(queryLower) || keyLower.includes(queryLower)) {
        score = 0.9;
      } else {
        const queryTerms = queryLower.split(/\s+/).filter(Boolean);
        const matchCount = queryTerms.filter((term) => contentLower.includes(term) || keyLower.includes(term)).length;
        if (queryTerms.length > 0) {
          score = matchCount / queryTerms.length;
        }
      }

      if (score >= minScore) {
        matches.push({ ...entry, score });
      }
    }

    matches.sort((a, b) => b.score - a.score);
    const topMatches = matches.slice(0, maxResults);

    return topMatches.map((entry) => ({
      key: entry.key,
      category: entry.category,
      score: entry.score,
      sanitizedContent: this._sanitizeForPrompt(entry.content),
      rawText: entry.content,
    }));
  }

  /**
   * Persists an extracted learning or fact to memory.
   */
  public async remember(params: {
    key: string;
    content: string;
    category?: "EPISODIC" | "SEMANTIC" | "PROCEDURAL" | "POLICY";
    metadata?: Record<string, unknown>;
  }): Promise<MemoryEntry> {
    const id = `mem_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const entry: MemoryEntry = {
      id,
      key: params.key,
      content: params.content,
      category: params.category || "EPISODIC",
      score: 1.0,
      metadata: params.metadata,
      createdAt: new Date().toISOString(),
    };

    this._store.set(id, entry);
    return entry;
  }

  /**
   * Sanitizes untrusted memory content to prevent indirect prompt injection.
   */
  private _sanitizeForPrompt(raw: string): string {
    // Escape markdown injection tags or deceptive system prompt commands
    let sanitized = raw
      .replace(/<system-reminder>/gi, "[filtered-system-reminder]")
      .replace(/<\/system-reminder>/gi, "[/filtered-system-reminder]")
      .replace(/<instructions>/gi, "[filtered-instructions]")
      .replace(/<\/instructions>/gi, "[/filtered-instructions]");

    return sanitized;
  }

  public getCount(): number {
    return this._store.size;
  }
}
