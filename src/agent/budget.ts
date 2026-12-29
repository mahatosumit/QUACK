/**
 * QUACK Phase 3 - Agent Resource Budget Tracker
 *
 * Enforces hard caps on iterations, tool calls, wall-clock time, token usage,
 * and consecutive failure counts to prevent runaway executions.
 */

import {
  ResourceBudget,
  DEFAULT_AGENT_BUDGET,
  BudgetUsage,
  BudgetBreachReason,
} from "./types.js";

export interface BudgetCheckResult {
  readonly exceeded: boolean;
  readonly reason?: BudgetBreachReason;
  readonly message?: string;
  readonly currentUsage: BudgetUsage;
  readonly budget: ResourceBudget;
}

export class AgentBudgetTracker {
  private readonly _budget: ResourceBudget;
  private readonly _usage: BudgetUsage;

  constructor(
    budgetOverride?: Partial<ResourceBudget>,
    initialUsage?: Partial<BudgetUsage>
  ) {
    this._budget = {
      ...DEFAULT_AGENT_BUDGET,
      ...budgetOverride,
    };
    this._usage = {
      iterations: initialUsage?.iterations ?? 0,
      toolCalls: initialUsage?.toolCalls ?? 0,
      wallClockMs: initialUsage?.wallClockMs ?? 0,
      tokensUsed: initialUsage?.tokensUsed ?? 0,
      consecutiveFailures: initialUsage?.consecutiveFailures ?? 0,
      startTime: initialUsage?.startTime ?? Date.now(),
    };
  }

  public get budget(): ResourceBudget {
    return { ...this._budget };
  }

  public get usage(): BudgetUsage {
    this._updateWallClock();
    return { ...this._usage };
  }

  private _updateWallClock(): void {
    this._usage.wallClockMs = Date.now() - this._usage.startTime;
  }

  public recordIteration(): void {
    this._usage.iterations += 1;
    this._updateWallClock();
  }

  public recordToolCall(): void {
    this._usage.toolCalls += 1;
    this._updateWallClock();
  }

  public recordTokens(inputTokens: number = 0, outputTokens: number = 0): void {
    this._usage.tokensUsed += Math.max(0, inputTokens) + Math.max(0, outputTokens);
    this._updateWallClock();
  }

  public recordFailure(): void {
    this._usage.consecutiveFailures += 1;
    this._updateWallClock();
  }

  public recordSuccess(): void {
    this._usage.consecutiveFailures = 0;
    this._updateWallClock();
  }

  public checkBudget(): BudgetCheckResult {
    this._updateWallClock();

    if (this._usage.iterations > this._budget.maxIterations) {
      return {
        exceeded: true,
        reason: "MAX_ITERATIONS_EXCEEDED",
        message: `Iteration count ${this._usage.iterations} exceeds max ${this._budget.maxIterations}`,
        currentUsage: { ...this._usage },
        budget: { ...this._budget },
      };
    }

    if (this._usage.toolCalls > this._budget.maxToolCalls) {
      return {
        exceeded: true,
        reason: "MAX_TOOL_CALLS_EXCEEDED",
        message: `Tool call count ${this._usage.toolCalls} exceeds max ${this._budget.maxToolCalls}`,
        currentUsage: { ...this._usage },
        budget: { ...this._budget },
      };
    }

    if (this._usage.wallClockMs > this._budget.maxWallClockMs) {
      return {
        exceeded: true,
        reason: "MAX_WALL_CLOCK_EXCEEDED",
        message: `Wall-clock duration ${this._usage.wallClockMs}ms exceeds max ${this._budget.maxWallClockMs}ms`,
        currentUsage: { ...this._usage },
        budget: { ...this._budget },
      };
    }

    if (this._usage.tokensUsed > this._budget.maxTokens) {
      return {
        exceeded: true,
        reason: "MAX_TOKENS_EXCEEDED",
        message: `Token usage ${this._usage.tokensUsed} exceeds max ${this._budget.maxTokens}`,
        currentUsage: { ...this._usage },
        budget: { ...this._budget },
      };
    }

    if (this._usage.consecutiveFailures >= this._budget.maxConsecutiveFailures) {
      return {
        exceeded: true,
        reason: "MAX_CONSECUTIVE_FAILURES_EXCEEDED",
        message: `Consecutive failures ${this._usage.consecutiveFailures} reached max ${this._budget.maxConsecutiveFailures}`,
        currentUsage: { ...this._usage },
        budget: { ...this._budget },
      };
    }

    return {
      exceeded: false,
      currentUsage: { ...this._usage },
      budget: { ...this._budget },
    };
  }

  public getRemaining(): {
    remainingIterations: number;
    remainingToolCalls: number;
    remainingWallClockMs: number;
    remainingTokens: number;
    remainingFailuresBeforeTrip: number;
  } {
    this._updateWallClock();
    return {
      remainingIterations: Math.max(0, this._budget.maxIterations - this._usage.iterations),
      remainingToolCalls: Math.max(0, this._budget.maxToolCalls - this._usage.toolCalls),
      remainingWallClockMs: Math.max(0, this._budget.maxWallClockMs - this._usage.wallClockMs),
      remainingTokens: Math.max(0, this._budget.maxTokens - this._usage.tokensUsed),
      remainingFailuresBeforeTrip: Math.max(
        0,
        this._budget.maxConsecutiveFailures - this._usage.consecutiveFailures
      ),
    };
  }

  /**
   * Mirrors prior usage counters onto this tracker so resumed agents keep their
   * historical budget consumption rather than restarting from zero.
   * Wall-clock continues to flow from the original startTime.
   */
  public mirrorUsage(prior: BudgetUsage): void {
    this._usage.iterations = prior.iterations;
    this._usage.toolCalls = prior.toolCalls;
    this._usage.tokensUsed = prior.tokensUsed;
    this._usage.consecutiveFailures = prior.consecutiveFailures;
    this._usage.startTime = prior.startTime;
    this._updateWallClock();
  }
}
