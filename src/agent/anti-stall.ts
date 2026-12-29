/**
 * QUACK Phase 3 - Anti-Stall Guard
 *
 * Detects infinite loops, repeated tool actions, oscillating behavior,
 * and zero-progress states in agent execution loops.
 */

import { ToolIntent, NormalizedToolResult } from "./types.js";

export type StallType =
  | "REPEATED_IDENTICAL_ACTION"
  | "REPEATED_IDENTICAL_FAILURE"
  | "OSCILLATING_ACTIONS"
  | "NO_PROGRESS_LOOP";

export interface StallDiagnosis {
  readonly stalled: boolean;
  readonly stallType?: StallType;
  readonly message?: string;
  readonly details?: Record<string, unknown>;
  readonly recommendation?: string;
}

export interface AntiStallConfig {
  readonly maxIdenticalActions?: number;
  readonly maxIdenticalFailures?: number;
  readonly maxOscillations?: number;
  readonly maxNoProgressIterations?: number;
  readonly windowSize?: number;
}

export interface ActionHistoryEntry {
  readonly toolName: string;
  readonly parametersHash: string;
  readonly status: string;
  readonly error?: string;
  readonly hasSideEffects?: boolean;
  readonly timestamp: number;
}

function stableStringify(obj: unknown): string {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return `[${obj.map(stableStringify).join(",")}]`;
  }
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  return `{${keys.map((k) => `"${k}":${stableStringify((obj as Record<string, unknown>)[k])}`).join(",")}}`;
}

export class AntiStallGuard {
  private readonly _maxIdenticalActions: number;
  private readonly _maxIdenticalFailures: number;
  private readonly _maxOscillations: number;
  private readonly _maxNoProgressIterations: number;
  private readonly _windowSize: number;

  private _history: ActionHistoryEntry[] = [];
  private _noProgressCount: number = 0;

  constructor(config?: AntiStallConfig) {
    this._maxIdenticalActions = config?.maxIdenticalActions ?? 3;
    this._maxIdenticalFailures = config?.maxIdenticalFailures ?? 2;
    this._maxOscillations = config?.maxOscillations ?? 2;
    this._maxNoProgressIterations = config?.maxNoProgressIterations ?? 4;
    this._windowSize = config?.windowSize ?? 20;
  }

  public recordAction(
    intent: ToolIntent,
    result: NormalizedToolResult,
    hasSideEffects: boolean = false
  ): void {
    const entry: ActionHistoryEntry = {
      toolName: intent.toolName,
      parametersHash: stableStringify(intent.parameters),
      status: result.status,
      error: result.error,
      hasSideEffects,
      timestamp: Date.now(),
    };

    this._history.push(entry);
    if (this._history.length > this._windowSize) {
      this._history.shift();
    }

    if (!hasSideEffects && result.status !== "SUCCESS") {
      this._noProgressCount += 1;
    } else if (hasSideEffects || result.status === "SUCCESS") {
      this._noProgressCount = 0;
    }
  }

  public recordNoProgress(): void {
    this._noProgressCount += 1;
  }

  public reset(): void {
    this._history = [];
    this._noProgressCount = 0;
  }

  public inspect(): StallDiagnosis {
    // 1. Check Repeated Identical Action (toolName + parameters)
    const identicalActionCheck = this._checkRepeatedIdenticalActions();
    if (identicalActionCheck.stalled) {
      return identicalActionCheck;
    }

    // 2. Check Repeated Identical Failure
    const identicalFailureCheck = this._checkRepeatedIdenticalFailures();
    if (identicalFailureCheck.stalled) {
      return identicalFailureCheck;
    }

    // 3. Check Oscillations (A -> B -> A -> B)
    const oscillationCheck = this._checkOscillations();
    if (oscillationCheck.stalled) {
      return oscillationCheck;
    }

    // 4. Check No-Progress Loop
    if (this._noProgressCount >= this._maxNoProgressIterations) {
      return {
        stalled: true,
        stallType: "NO_PROGRESS_LOOP",
        message: `Agent executed ${this._noProgressCount} iterations without state changes or progress`,
        details: { noProgressCount: this._noProgressCount },
        recommendation: "Re-evaluate plan and attempt alternative execution strategy or ask user",
      };
    }

    return { stalled: false };
  }

  private _checkRepeatedIdenticalActions(): StallDiagnosis {
    if (this._history.length < this._maxIdenticalActions) {
      return { stalled: false };
    }

    const recent = this._history.slice(-this._maxIdenticalActions);
    const first = recent[0];
    const allIdentical = recent.every(
      (entry) =>
        entry.toolName === first.toolName &&
        entry.parametersHash === first.parametersHash
    );

    if (allIdentical) {
      return {
        stalled: true,
        stallType: "REPEATED_IDENTICAL_ACTION",
        message: `Tool '${first.toolName}' called ${this._maxIdenticalActions} times consecutively with identical arguments`,
        details: {
          toolName: first.toolName,
          repeatCount: this._maxIdenticalActions,
        },
        recommendation: "Prevent identical tool call, adapt arguments, or change plan step",
      };
    }

    return { stalled: false };
  }

  private _checkRepeatedIdenticalFailures(): StallDiagnosis {
    if (this._history.length < this._maxIdenticalFailures) {
      return { stalled: false };
    }

    const recent = this._history.slice(-this._maxIdenticalFailures);
    const first = recent[0];
    const allFailedSame = recent.every(
      (entry) =>
        entry.status !== "SUCCESS" &&
        entry.toolName === first.toolName &&
        entry.error === first.error
    );

    if (allFailedSame && first.error) {
      return {
        stalled: true,
        stallType: "REPEATED_IDENTICAL_FAILURE",
        message: `Tool '${first.toolName}' failed ${this._maxIdenticalFailures} times consecutively with error: ${first.error}`,
        details: {
          toolName: first.toolName,
          error: first.error,
          repeatCount: this._maxIdenticalFailures,
        },
        recommendation: "Escalate to recovery engine to repair parameters or re-route capability",
      };
    }

    return { stalled: false };
  }

  private _checkOscillations(): StallDiagnosis {
    // Check for 2-step oscillation (A -> B -> A -> B)
    if (this._history.length >= 4) {
      const h = this._history.slice(-4);
      const a1 = `${h[0].toolName}:${h[0].parametersHash}`;
      const b1 = `${h[1].toolName}:${h[1].parametersHash}`;
      const a2 = `${h[2].toolName}:${h[2].parametersHash}`;
      const b2 = `${h[3].toolName}:${h[3].parametersHash}`;

      if (a1 === a2 && b1 === b2 && a1 !== b1) {
        return {
          stalled: true,
          stallType: "OSCILLATING_ACTIONS",
          message: `Detected 2-state oscillating action loop between '${h[0].toolName}' and '${h[1].toolName}'`,
          details: { toolA: h[0].toolName, toolB: h[1].toolName },
          recommendation: "Break oscillation cycle by forcing replanning or alternate tool choice",
        };
      }
    }

    return { stalled: false };
  }
}
