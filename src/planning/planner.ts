/**
 * QUACK Phase 3 - Planning Engine
 *
 * Decomposes objectives into structured, inspectable multi-step execution plans.
 */

import { ExecutionPlan, PlanStep } from "./types.js";

export interface PlannerOptions {
  readonly maxSteps?: number;
  readonly defaultToolHints?: Record<string, string[]>;
}

export class Planner {
  private readonly _maxSteps: number;

  constructor(options?: PlannerOptions) {
    this._maxSteps = options?.maxSteps ?? 10;
  }

  /**
   * Generates a structured execution plan from an objective and optional context.
   */
  public createPlan(
    objective: string,
    context?: {
      workspaceFiles?: string[];
      hints?: string[];
      steps?: Array<{ title: string; description: string; toolHints?: string[] }>;
    }
  ): ExecutionPlan {
    const planId = `plan_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const now = new Date().toISOString();

    let steps: PlanStep[];

    if (context?.steps && context.steps.length > 0) {
      steps = context.steps.slice(0, this._maxSteps).map((s, idx) => ({
        id: `step_${idx + 1}`,
        index: idx,
        title: s.title,
        description: s.description,
        toolHints: s.toolHints || [],
        status: "PENDING",
      }));
    } else {
      steps = this._decomposeObjective(objective, context?.workspaceFiles);
    }

    return {
      planId,
      objective,
      steps,
      currentStepIndex: 0,
      status: "NOT_STARTED",
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
  }

  private _decomposeObjective(
    objective: string,
    workspaceFiles?: string[]
  ): PlanStep[] {
    const lower = objective.toLowerCase();
    const steps: PlanStep[] = [];

    // Step 1: Investigation & Context Gathering
    steps.push({
      id: "step_1",
      index: 0,
      title: "Inspect and Understand Context",
      description: `Gather relevant workspace files, configs, and background context for: ${objective}`,
      toolHints: ["read_file", "grep_search", "list_directory"],
      status: "PENDING",
    });

    // Step 2: Implementation / Core Action
    if (lower.includes("fix") || lower.includes("bug") || lower.includes("error") || lower.includes("issue")) {
      steps.push({
        id: "step_2",
        index: 1,
        title: "Identify Root Cause & Implement Fix",
        description: "Analyze the root cause and make surgical code modifications to resolve the issue",
        toolHints: ["read_file", "edit_file", "write_file"],
        status: "PENDING",
      });
    } else if (lower.includes("create") || lower.includes("add") || lower.includes("build") || lower.includes("implement")) {
      steps.push({
        id: "step_2",
        index: 1,
        title: "Implement Solution",
        description: "Create the necessary files, modules, and tests according to the requirements",
        toolHints: ["write_file", "edit_file"],
        status: "PENDING",
      });
    } else if (lower.includes("test") || lower.includes("verify") || lower.includes("audit")) {
      steps.push({
        id: "step_2",
        index: 1,
        title: "Execute Tests and Audits",
        description: "Run test suites, inspect system behavior, and record validation metrics",
        toolHints: ["execute_command", "read_file"],
        status: "PENDING",
      });
    } else {
      steps.push({
        id: "step_2",
        index: 1,
        title: "Execute Core Task Action",
        description: `Execute core operations required for: ${objective}`,
        toolHints: ["read_file", "write_file", "execute_command"],
        status: "PENDING",
      });
    }

    // Step 3: Verification & Completion
    steps.push({
      id: "step_3",
      index: 2,
      title: "Verify Outcomes & Finalize",
      description: "Verify that all changes are correct, tests pass, and objectives are fulfilled without regressions",
      toolHints: ["execute_command", "read_file"],
      status: "PENDING",
    });

    return steps;
  }
}
