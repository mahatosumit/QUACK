/**
 * QUACK Phase 3 - Agent Event Streaming
 *
 * Implements real-time event broadcasting and listener management
 * for agent execution lifecycle and OODA phases.
 */

import { AgentEvent, AgentEventType, AgentEventListener } from "./types.js";

export class AgentEventStream {
  private readonly _listeners: Set<AgentEventListener> = new Set();
  private readonly _eventHistory: AgentEvent[] = [];
  private readonly _maxHistory: number;

  constructor(maxHistory: number = 1000) {
    this._maxHistory = maxHistory;
  }

  public subscribe(listener: AgentEventListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  public emit(
    type: AgentEventType,
    agentId: string,
    data: Record<string, unknown> = {},
    meta?: { sessionId?: string; missionId?: string }
  ): AgentEvent {
    const event: AgentEvent = {
      type,
      agentId,
      sessionId: meta?.sessionId,
      missionId: meta?.missionId,
      timestamp: new Date().toISOString(),
      data,
    };

    this._eventHistory.push(event);
    if (this._eventHistory.length > this._maxHistory) {
      this._eventHistory.shift();
    }

    // Notify listeners asynchronously/synchronously without throwing
    for (const listener of this._listeners) {
      try {
        const result = listener(event);
        if (result && typeof (result as Promise<void>).catch === "function") {
          (result as Promise<void>).catch((err) => {
            console.error(`[AgentEventStream] Error in async listener for ${type}:`, err);
          });
        }
      } catch (err) {
        console.error(`[AgentEventStream] Error in listener for ${type}:`, err);
      }
    }

    return event;
  }

  public getHistory(): readonly AgentEvent[] {
    return [...this._eventHistory];
  }

  public clearHistory(): void {
    this._eventHistory.length = 0;
  }
}
