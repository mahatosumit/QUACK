/**
 * QUACK Phase 3 - Agent State Machine
 *
 * Implements the deterministic 12-state state machine for the agent execution engine.
 * Enforces valid state transitions and emits transition telemetry.
 */

import {
  AgentState,
  AGENT_STATES,
  TERMINAL_AGENT_STATES,
  StateTransitionEvent,
} from "./types.js";

/**
 * Transition rule definition mapping each source state to valid target states.
 */
export const VALID_AGENT_TRANSITIONS: Readonly<Record<AgentState, readonly AgentState[]>> = {
  IDLE: ["UNDERSTANDING", "FAILED", "CANCELLED"],
  UNDERSTANDING: ["CONTEXT_BUILDING", "PLANNING", "FAILED", "CANCELLED"],
  CONTEXT_BUILDING: ["PLANNING", "EXECUTING", "FAILED", "CANCELLED"],
  PLANNING: ["EXECUTING", "AWAITING_APPROVAL", "FAILED", "CANCELLED"],
  EXECUTING: ["OBSERVING", "AWAITING_APPROVAL", "RECOVERING", "FAILED", "CANCELLED"],
  // OBSERVING and VERIFYING may both surface an approval gate when the broker
  // returns REQUIRE_APPROVAL during the ACT sub-phase.
  OBSERVING: ["VERIFYING", "EXECUTING", "PLANNING", "RECOVERING", "AWAITING_APPROVAL", "FAILED", "CANCELLED"],
  VERIFYING: ["COMPLETED", "EXECUTING", "PLANNING", "RECOVERING", "AWAITING_APPROVAL", "FAILED", "CANCELLED"],
  RECOVERING: ["PLANNING", "EXECUTING", "AWAITING_APPROVAL", "FAILED", "CANCELLED"],
  AWAITING_APPROVAL: ["EXECUTING", "PLANNING", "RECOVERING", "CANCELLED", "FAILED"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export type TransitionListener = (event: StateTransitionEvent) => void | Promise<void>;

export class InvalidStateTransitionError extends Error {
  constructor(
    public readonly fromState: AgentState,
    public readonly toState: AgentState,
    message?: string
  ) {
    super(
      message ||
        `Invalid agent state transition from '${fromState}' to '${toState}'. Allowed targets: [${
          VALID_AGENT_TRANSITIONS[fromState]?.join(", ") || "none"
        }]`
    );
    this.name = "InvalidStateTransitionError";
  }
}

export class AgentStateMachine {
  private _currentState: AgentState = "IDLE";
  private _history: StateTransitionEvent[] = [];
  private _listeners: Set<TransitionListener> = new Set();

  constructor(initialState: AgentState = "IDLE") {
    if (!AGENT_STATES.includes(initialState)) {
      throw new Error(`Invalid initial agent state: ${initialState}`);
    }
    this._currentState = initialState;
  }

  public get currentState(): AgentState {
    return this._currentState;
  }

  public get history(): readonly StateTransitionEvent[] {
    return [...this._history];
  }

  public isTerminal(): boolean {
    return TERMINAL_AGENT_STATES.has(this._currentState);
  }

  public isActive(): boolean {
    return !this.isTerminal() && this._currentState !== "IDLE";
  }

  public canTransitionTo(toState: AgentState): boolean {
    const allowed = VALID_AGENT_TRANSITIONS[this._currentState];
    return Array.isArray(allowed) && allowed.includes(toState);
  }

  public transition(
    toState: AgentState,
    reason?: string,
    metadata?: Record<string, unknown>
  ): StateTransitionEvent {
    if (!this.canTransitionTo(toState)) {
      throw new InvalidStateTransitionError(this._currentState, toState);
    }

    const fromState = this._currentState;
    const event: StateTransitionEvent = {
      fromState,
      toState,
      timestamp: new Date().toISOString(),
      reason,
      metadata,
    };

    this._currentState = toState;
    this._history.push(event);

    for (const listener of this._listeners) {
      try {
        const result = listener(event);
        if (result instanceof Promise) {
          result.catch((err) => {
            console.error("Error in async state machine listener:", err);
          });
        }
      } catch (err) {
        console.error("Error in state machine listener:", err);
      }
    }

    return event;
  }

  public onTransition(listener: TransitionListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  public reset(toState: AgentState = "IDLE"): void {
    this._currentState = toState;
    this._history = [];
  }
}
