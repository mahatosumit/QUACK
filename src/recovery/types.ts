/**
 * QUACK Phase 3 - Recovery Engine Types
 *
 * Defines failure categories, recovery strategies, and mitigation actions.
 */

export type FailureCategory =
  | "TRANSIENT"
  | "PERMANENT"
  | "PERMISSION"
  | "RESOURCE"
  | "VALIDATION"
  | "MODEL";

export type RecoveryStrategy =
  | "RETRY_WITH_BACKOFF"
  | "ADAPT_ARGUMENTS"
  | "REPLAN_STEP"
  | "PRUNE_CONTEXT"
  | "REQUEST_HUMAN_APPROVAL"
  | "FAIL_TERMINAL";

export interface FailureAnalysis {
  readonly category: FailureCategory;
  readonly reason: string;
  readonly retryable: boolean;
  readonly recommendedStrategy: RecoveryStrategy;
  readonly suggestedParameters?: Record<string, unknown>;
  readonly backoffMs?: number;
}

export interface RecoveryAction {
  readonly strategy: RecoveryStrategy;
  readonly rationale: string;
  readonly delayMs?: number;
  readonly modifiedParameters?: Record<string, unknown>;
  readonly shouldReplan: boolean;
  readonly escalateToApproval: boolean;
  readonly terminate: boolean;
}
