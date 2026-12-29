/**
 * QUACK Phase 3 - Agent Resumption Manager
 *
 * Validates checkpoint integrity and restores execution state
 * for seamless cold resumption of interrupted agent tasks.
 */

import { AgentCheckpoint, AgentCheckpointEngine } from "./checkpoint.js";
import { AgentBudgetTracker } from "./budget.js";
import { AgentContextEngine } from "./context-engine.js";
import { AgentStateMachine } from "./state-machine.js";
import { IterationRecord } from "./types.js";
import { ExecutionPlan } from "../planning/types.js";

export interface ResumedAgentContext {
  readonly agentId: string;
  readonly objective: string;
  readonly stateMachine: AgentStateMachine;
  readonly budgetTracker: AgentBudgetTracker;
  readonly contextEngine: AgentContextEngine;
  readonly iterationHistory: IterationRecord[];
  readonly currentIteration: number;
  readonly activePlan?: ExecutionPlan;
}

export class AgentResumeManager {
  /**
   * Restores a checkpoint into a fresh agent runtime. Delegates budget/state/context/history
   * rehydration to the same classes the original run used so invariants hold.
   * Integrity is verified via the checkpoint engine's cryptographic checksum.
   */
  public static resumeFromCheckpoint(
    checkpoint: AgentCheckpoint,
    checkpointEngine?: AgentCheckpointEngine
  ): ResumedAgentContext {
    // Integrity gate (F3): tampered checkpoints are rejected before any restore.
    if (checkpointEngine && !checkpointEngine.isValid(checkpoint.checkpointId)) {
      throw new Error(`Invalid or tampered checkpoint: ${checkpoint.checkpointId}`);
    }

    // 1. Rehydrate State Machine
    const stateMachine = new AgentStateMachine(checkpoint.state);

    // 2. Rehydrate Budget Tracker with prior usage preserved.
    const budgetTracker = new AgentBudgetTracker(checkpoint.budget, checkpoint.usage);

    // 3. Rehydrate Context Engine
    const contextEngine = new AgentContextEngine();
    for (const item of checkpoint.contextItems) {
      contextEngine.addItem(item);
    }

    return {
      agentId: checkpoint.agentId,
      objective: checkpoint.objective,
      stateMachine,
      budgetTracker,
      contextEngine,
      iterationHistory: [...checkpoint.iterationHistory],
      currentIteration: checkpoint.currentIteration,
      activePlan: checkpoint.activePlan,
    };
  }
}
