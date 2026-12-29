/**
 * QUACK Phase 3 - Recovery Engine
 *
 * Coordinates failure classification, recovery policy execution, argument adaptation,
 * backoff delays, and plan regeneration.
 */

import { FailureClassifier } from "./classifier.js";
import { RecoveryPolicyManager } from "./policies.js";
import { FailureAnalysis, RecoveryAction } from "./types.js";

export class RecoveryEngine {
  private readonly _classifier: FailureClassifier = new FailureClassifier();
  private readonly _policyManager: RecoveryPolicyManager;
  private readonly _failureCounts: Map<string, number> = new Map();

  constructor(maxRetries: number = 3) {
    this._policyManager = new RecoveryPolicyManager({ maxRetries });
  }

  public analyzeFailure(errorOrResult: unknown): FailureAnalysis {
    return this._classifier.classify(errorOrResult);
  }

  public planRecovery(key: string, analysis: FailureAnalysis): RecoveryAction {
    const count = this._failureCounts.get(key) || 0;
    const action = this._policyManager.determineAction(
      analysis.category,
      count,
      analysis.reason
    );

    this._failureCounts.set(key, count + 1);
    return action;
  }

  public recordSuccess(key: string): void {
    this._failureCounts.delete(key);
  }

  public reset(): void {
    this._failureCounts.clear();
  }
}
