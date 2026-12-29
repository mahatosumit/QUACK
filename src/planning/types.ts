/**
 * QUACK Phase 3 - Planning Types
 *
 * Defines contracts for execution plans, step graphs, dependencies, and re-planning.
 */

export type PlanStepStatus =
  | "PENDING"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED";

export type PlanStatus =
  | "NOT_STARTED"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "FAILED"
  | "REPLANNING";

export interface PlanStep {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly description: string;
  readonly expectedOutcome?: string;
  readonly toolHints?: readonly string[];
  readonly dependencies?: readonly string[];
  status: PlanStepStatus;
  result?: unknown;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ExecutionPlan {
  readonly planId: string;
  readonly objective: string;
  readonly steps: PlanStep[];
  currentStepIndex: number;
  status: PlanStatus;
  version: number;
  readonly createdAt: string;
  updatedAt: string;
  readonly metadata?: Record<string, unknown>;
}
