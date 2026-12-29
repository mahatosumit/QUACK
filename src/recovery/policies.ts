/**
 * QUACK Phase 3 - Recovery Policies
 *
 * Defines deterministic failure mitigation policies based on failure category,
 * attempt count, and resource budgets.
 */

import { FailureCategory, RecoveryAction } from "./types.js";

export interface PolicyConfig {
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
}

export class RecoveryPolicyManager {
  private readonly _maxRetries: number;
  private readonly _baseBackoffMs: number;

  constructor(config?: PolicyConfig) {
    this._maxRetries = config?.maxRetries ?? 3;
    this._baseBackoffMs = config?.baseBackoffMs ?? 500;
  }

  public determineAction(
    category: FailureCategory,
    attemptCount: number,
    customReason?: string
  ): RecoveryAction {
    if (attemptCount >= this._maxRetries) {
      return {
        strategy: "FAIL_TERMINAL",
        rationale: `Exceeded maximum recovery attempts (${this._maxRetries}) for failure category: ${category}`,
        shouldReplan: false,
        escalateToApproval: false,
        terminate: true,
      };
    }

    switch (category) {
      case "TRANSIENT": {
        const delayMs = this._baseBackoffMs * Math.pow(2, attemptCount);
        return {
          strategy: "RETRY_WITH_BACKOFF",
          rationale: `Transient failure detected. Backing off for ${delayMs}ms (attempt ${attemptCount + 1}/${this._maxRetries})`,
          delayMs,
          shouldReplan: false,
          escalateToApproval: false,
          terminate: false,
        };
      }

      case "VALIDATION": {
        return {
          strategy: "ADAPT_ARGUMENTS",
          rationale: customReason || "Parameter or schema validation failed. Adapting tool arguments for next attempt.",
          shouldReplan: false,
          escalateToApproval: false,
          terminate: false,
        };
      }

      case "PERMISSION": {
        return {
          strategy: "REQUEST_HUMAN_APPROVAL",
          rationale: customReason || "Privileged capability requires explicit human authorization.",
          shouldReplan: false,
          escalateToApproval: true,
          terminate: false,
        };
      }

      case "RESOURCE": {
        const delayMs = this._baseBackoffMs * 2 * Math.pow(2, attemptCount);
        return {
          strategy: "RETRY_WITH_BACKOFF",
          rationale: `Resource constraint or rate limit. Backing off for ${delayMs}ms.`,
          delayMs,
          shouldReplan: false,
          escalateToApproval: false,
          terminate: false,
        };
      }

      case "MODEL": {
        return {
          strategy: "PRUNE_CONTEXT",
          rationale: "Context length or model error. Pruning context and compressing prompt history.",
          shouldReplan: false,
          escalateToApproval: false,
          terminate: false,
        };
      }

      case "PERMANENT":
      default: {
        return {
          strategy: "REPLAN_STEP",
          rationale: `Permanent failure encountered on current step: ${customReason || "Unknown failure"}. Triggering step re-plan.`,
          shouldReplan: true,
          escalateToApproval: false,
          terminate: false,
        };
      }
    }
  }
}
