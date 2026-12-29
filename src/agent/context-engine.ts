/**
 * QUACK Phase 3 - Agent Context Engine
 *
 * Implements context management with provenance tracking, token budgeting,
 * relevance sorting, and untrusted input isolation.
 */

export type ContextProvenance =
  | "SYSTEM"
  | "USER"
  | "MISSION"
  | "FILE"
  | "TOOL"
  | "VERIFICATION"
  | "MEMORY"
  | "EVENT"
  | "OBSERVATION";

export type ContextTrustLevel = "TRUSTED" | "UNTRUSTED" | "DERIVED";

export interface ContextItem {
  readonly id: string;
  readonly provenance: ContextProvenance;
  readonly trustLevel: ContextTrustLevel;
  readonly content: string;
  readonly priority: number; // Higher number = higher priority (1 - 100)
  readonly estimatedTokens: number;
  readonly sourceRef?: string;
  readonly timestamp: string;
  readonly isSystemDirective?: boolean;
}

export interface ContextBudget {
  readonly maxTokens: number;
  readonly systemReservedTokens: number;
  readonly toolReservedTokens: number;
  readonly memoryReservedTokens: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxTokens: 128_000,
  systemReservedTokens: 10_000,
  toolReservedTokens: 40_000,
  memoryReservedTokens: 20_000,
};

export class AgentContextEngine {
  private readonly _items: Map<string, ContextItem> = new Map();
  private readonly _budget: ContextBudget;

  constructor(budget: Partial<ContextBudget> = {}) {
    this._budget = { ...DEFAULT_CONTEXT_BUDGET, ...budget };
  }

  /**
   * Approximate token count (1 token ~= 4 chars)
   */
  public static estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
  }

  public addItem(item: Omit<ContextItem, "id" | "estimatedTokens" | "timestamp"> & { id?: string; timestamp?: string }): ContextItem {
    const id = item.id || `ctx_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const estimatedTokens = AgentContextEngine.estimateTokens(item.content);
    const timestamp = item.timestamp || new Date().toISOString();

    const fullItem: ContextItem = {
      ...item,
      id,
      estimatedTokens,
      timestamp,
    };

    this._items.set(id, fullItem);
    return fullItem;
  }

  public addSystemDirective(content: string, sourceRef: string = "system:core"): ContextItem {
    return this.addItem({
      provenance: "SYSTEM",
      trustLevel: "TRUSTED",
      content,
      priority: 100,
      sourceRef,
      isSystemDirective: true,
    });
  }

  public addUserPrompt(content: string): ContextItem {
    return this.addItem({
      provenance: "USER",
      trustLevel: "TRUSTED",
      content,
      priority: 95,
      sourceRef: "user:input",
    });
  }

  public addObservation(content: string, sourceRef?: string): ContextItem {
    return this.addItem({
      provenance: "OBSERVATION",
      trustLevel: "DERIVED",
      content,
      priority: 80,
      sourceRef,
    });
  }

  public addFileContent(filePath: string, content: string): ContextItem {
    // Untrusted input: isolate and tag
    const formattedContent = `[FILE CONTENT: ${filePath} (UNTRUSTED DATA)]\n${content}\n[/FILE CONTENT]`;
    return this.addItem({
      provenance: "FILE",
      trustLevel: "UNTRUSTED",
      content: formattedContent,
      priority: 60,
      sourceRef: filePath,
    });
  }

  public addToolResult(toolName: string, output: string, status: string): ContextItem {
    const formattedContent = `[TOOL RESULT: ${toolName} | Status: ${status} (UNTRUSTED DATA)]\n${output}\n[/TOOL RESULT]`;
    return this.addItem({
      provenance: "TOOL",
      trustLevel: "UNTRUSTED",
      content: formattedContent,
      priority: 70,
      sourceRef: `tool:${toolName}`,
    });
  }

  public addRecalledMemory(key: string, content: string, score: number = 0.5): ContextItem {
    // Untrusted input: isolate memory
    const formattedContent = `[RECALLED MEMORY: ${key} | Relevance: ${score.toFixed(2)} (UNTRUSTED DATA)]\n${content}\n[/RECALLED MEMORY]`;
    return this.addItem({
      provenance: "MEMORY",
      trustLevel: "UNTRUSTED",
      content: formattedContent,
      priority: Math.round(50 + score * 20),
      sourceRef: `memory:${key}`,
    });
  }

  public addVerification(content: string): ContextItem {
    return this.addItem({
      provenance: "VERIFICATION",
      trustLevel: "DERIVED",
      content,
      priority: 85,
      sourceRef: "verifier:result",
    });
  }

  public getItem(id: string): ContextItem | undefined {
    return this._items.get(id);
  }

  public removeItem(id: string): boolean {
    return this._items.delete(id);
  }

  public clear(): void {
    this._items.clear();
  }

  public getAllItems(): readonly ContextItem[] {
    return Array.from(this._items.values());
  }

  /**
   * Compiles structured context prioritizing high-priority items and enforcing token budget.
   */
  public compileContext(): {
    formattedPrompt: string;
    totalTokens: number;
    retainedItems: readonly ContextItem[];
    prunedItemCount: number;
  } {
    const all = Array.from(this._items.values()).sort((a, b) => {
      if (b.priority !== a.priority) {
        return b.priority - a.priority;
      }
      return a.timestamp.localeCompare(b.timestamp);
    });

    let currentTokens = 0;
    const retained: ContextItem[] = [];
    let pruned = 0;

    for (const item of all) {
      if (currentTokens + item.estimatedTokens <= this._budget.maxTokens) {
        retained.push(item);
        currentTokens += item.estimatedTokens;
      } else {
        pruned++;
      }
    }

    // Preserve temporal order in final prompt assembly
    retained.sort((a, b) => {
      // System directives always first
      if (a.isSystemDirective && !b.isSystemDirective) return -1;
      if (!a.isSystemDirective && b.isSystemDirective) return 1;
      return a.timestamp.localeCompare(b.timestamp);
    });

    const formattedPrompt = retained.map((item) => item.content).join("\n\n");

    return {
      formattedPrompt,
      totalTokens: currentTokens,
      retainedItems: retained,
      prunedItemCount: pruned,
    };
  }
}
