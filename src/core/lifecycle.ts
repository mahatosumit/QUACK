import {
  createId,
  fail,
  now,
  ok,
  type ExecutionPhase,
  type IsoTimestamp,
  type JsonObject,
  type QuackResult,
} from "./types.js";
import { ExecutionError, ValidationError } from "./errors.js";
import type { EventBus } from "../events/event-bus.js";

export interface PhaseTransitionRecord {
  readonly from: ExecutionPhase;
  readonly to: ExecutionPhase;
  readonly timestamp: IsoTimestamp;
  readonly reason?: string;
  readonly metadata?: JsonObject;
}

export interface ExecutionLifecycleState {
  readonly executionId: string;
  readonly currentPhase: ExecutionPhase;
  readonly startedAt: IsoTimestamp;
  readonly completedAt?: IsoTimestamp;
  readonly transitions: readonly PhaseTransitionRecord[];
  readonly phaseDurationsMs: Record<ExecutionPhase, number>;
  readonly isTerminal: boolean;
}

const VALID_TRANSITIONS: Record<ExecutionPhase, readonly ExecutionPhase[]> = {
  CREATE: ["INITIALIZE", "CANCELLED", "FAILED"],
  INITIALIZE: ["RUN", "CANCELLED", "FAILED"],
  RUN: ["OBSERVE", "COMPLETE", "CANCELLED", "FAILED"],
  OBSERVE: ["RUN", "COMPLETE", "CANCELLED", "FAILED"],
  COMPLETE: [],
  FAILED: [],
  CANCELLED: [],
};

const TERMINAL_PHASES: ReadonlySet<ExecutionPhase> = new Set(["COMPLETE", "FAILED", "CANCELLED"]);

export interface ExecutionLifecycleOptions {
  readonly executionId?: string;
  readonly eventBus?: EventBus;
  readonly sessionId?: string;
  readonly missionId?: string;
  readonly taskId?: string;
  readonly actor?: string;
}

export class ExecutionLifecycle {
  readonly executionId: string;
  private _currentPhase: ExecutionPhase = "CREATE";
  private readonly _startedAt: IsoTimestamp;
  private _completedAt?: IsoTimestamp;
  private readonly _transitions: PhaseTransitionRecord[] = [];
  private readonly _phaseEnteredAt: Map<ExecutionPhase, number> = new Map();
  private readonly _phaseDurationsMs: Record<ExecutionPhase, number> = {
    CREATE: 0,
    INITIALIZE: 0,
    RUN: 0,
    OBSERVE: 0,
    COMPLETE: 0,
    FAILED: 0,
    CANCELLED: 0,
  };

  constructor(private readonly options: ExecutionLifecycleOptions = {}) {
    this.executionId = options.executionId ?? createId("exec");
    this._startedAt = now();
    this._phaseEnteredAt.set("CREATE", Date.now());
  }

  get currentPhase(): ExecutionPhase {
    return this._currentPhase;
  }

  get isTerminal(): boolean {
    return TERMINAL_PHASES.has(this._currentPhase);
  }

  get state(): ExecutionLifecycleState {
    return {
      executionId: this.executionId,
      currentPhase: this._currentPhase,
      startedAt: this._startedAt,
      completedAt: this._completedAt,
      transitions: [...this._transitions],
      phaseDurationsMs: { ...this._phaseDurationsMs },
      isTerminal: this.isTerminal,
    };
  }

  canTransitionTo(targetPhase: ExecutionPhase): boolean {
    const allowed = VALID_TRANSITIONS[this._currentPhase];
    return allowed.includes(targetPhase);
  }

  transition(
    targetPhase: ExecutionPhase,
    reason?: string,
    metadata?: JsonObject,
  ): QuackResult<ExecutionLifecycleState> {
    if (this.isTerminal) {
      return fail(
        new ExecutionError(
          `Cannot transition from terminal phase '${this._currentPhase}' to '${targetPhase}'.`,
          "execution.terminal_phase",
          false,
          { currentPhase: this._currentPhase, targetPhase },
        ).toQuackError(),
      );
    }

    if (!this.canTransitionTo(targetPhase)) {
      return fail(
        new ValidationError(
          `Invalid phase transition from '${this._currentPhase}' to '${targetPhase}'. Allowed: [${VALID_TRANSITIONS[this._currentPhase].join(", ")}]`,
          "execution.invalid_transition",
          { currentPhase: this._currentPhase, targetPhase },
        ).toQuackError(),
      );
    }

    const prevPhase = this._currentPhase;
    const nowTimestamp = now();
    const nowMs = Date.now();

    // Accumulate duration in the previous phase
    const enteredAt = this._phaseEnteredAt.get(prevPhase);
    if (enteredAt !== undefined) {
      this._phaseDurationsMs[prevPhase] += nowMs - enteredAt;
    }

    this._currentPhase = targetPhase;
    this._phaseEnteredAt.set(targetPhase, nowMs);

    const record: PhaseTransitionRecord = {
      from: prevPhase,
      to: targetPhase,
      timestamp: nowTimestamp,
      reason,
      metadata,
    };
    this._transitions.push(record);

    if (TERMINAL_PHASES.has(targetPhase)) {
      this._completedAt = nowTimestamp;
    }

    if (this.options.eventBus) {
      void this.options.eventBus.emit("harness.execution.completed", {
        executionId: this.executionId,
        fromPhase: prevPhase,
        toPhase: targetPhase,
        isTerminal: this.isTerminal,
        reason: reason ?? null,
      }, {
        sessionId: this.options.sessionId,
        missionId: this.options.missionId,
        taskId: this.options.taskId,
        executionId: this.executionId,
        actor: this.options.actor ?? "runtime",
      });
    }

    return ok(this.state);
  }
}
