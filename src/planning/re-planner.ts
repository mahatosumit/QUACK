/**
 * QUACK Phase 3 - Re-Planning Engine
 *
 * Dynamically modifies and adapts execution plans based on unexpected observations,
 * step failures, or modified task constraints.
 */

import { ExecutionPlan, PlanStep } from "./types.js";

export interface RePlanOptions {
  readonly reason: string;
  readonly failedStepId?: string;
  readonly newSteps?: Array<{ title: string; description: string; toolHints?: string[] }>;
  readonly skipRemaining?: boolean;
}

export class RePlanner {
  /**
   * Revises an existing execution plan, incrementing the version and adjusting steps.
   */
  public replan(plan: ExecutionPlan, options: RePlanOptions): ExecutionPlan {
    const updatedSteps: PlanStep[] = [];
    const now = new Date().toISOString();

    for (let i = 0; i < plan.steps.length; i++) {
      const step = { ...plan.steps[i] };

      if (step.id === options.failedStepId) {
        step.status = "FAILED";
        step.error = options.reason;
        step.completedAt = now;
        updatedSteps.push(step);

        // If recovery steps provided, insert them immediately after the failed step
        if (options.newSteps && options.newSteps.length > 0) {
          options.newSteps.forEach((ns, nIdx) => {
            updatedSteps.push({
              id: `recovery_step_${plan.version + 1}_${nIdx + 1}`,
              index: updatedSteps.length,
              title: `[Recovery] ${ns.title}`,
              description: ns.description,
              toolHints: ns.toolHints || [],
              status: "PENDING",
            });
          });
        }
      } else if (step.status === "PENDING" && options.skipRemaining) {
        step.status = "SKIPPED";
        updatedSteps.push(step);
      } else {
        step.index = updatedSteps.length;
        updatedSteps.push(step);
      }
    }

    // Determine current step index (first non-completed, non-skipped, non-failed step)
    let nextIndex = updatedSteps.findIndex(
      (s) => s.status === "PENDING" || s.status === "IN_PROGRESS"
    );
    if (nextIndex === -1) {
      nextIndex = updatedSteps.length;
    }

    return {
      planId: plan.planId,
      objective: plan.objective,
      steps: updatedSteps,
      currentStepIndex: nextIndex,
      status: nextIndex >= updatedSteps.length ? "COMPLETED" : "IN_PROGRESS",
      version: plan.version + 1,
      createdAt: plan.createdAt,
      updatedAt: now,
      metadata: {
        ...plan.metadata,
        lastReplanReason: options.reason,
      },
    };
  }
}
