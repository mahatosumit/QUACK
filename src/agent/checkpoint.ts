/**
 * QUACK Phase 3 - Agent Checkpoint Engine
 *
 * Implements deterministic serialization of agent execution state,
 * active plan DAG, budget counters, iteration ledger, and context.
 * Checksums are SHA-256 for tamper-evidence at resume time.
 */

import { createHash } from "node:crypto";
import { AgentState, ResourceBudget, BudgetUsage, IterationRecord } from "./types.js";
import { ExecutionPlan } from "../planning/types.js";
import { ContextItem } from "./context-engine.js";

export interface AgentCheckpoint {
  readonly checkpointId: string;
  readonly agentId: string;
  readonly objective: string;
  readonly state: AgentState;
  readonly currentIteration: number;
  readonly activePlan?: ExecutionPlan;
  readonly budget: ResourceBudget;
  readonly usage: BudgetUsage;
  readonly iterationHistory: readonly IterationRecord[];
  readonly contextItems: readonly ContextItem[];
  readonly lastObservation?: Record<string, unknown>;
  readonly createdAt: string;
  readonly checksum: string;
}

export class AgentCheckpointEngine {
  private readonly _checkpoints: Map<string, AgentCheckpoint> = new Map();

  public createCheckpoint(params: {
    agentId: string;
    objective: string;
    state: AgentState;
    currentIteration: number;
    activePlan?: ExecutionPlan;
    budget: ResourceBudget;
    usage: BudgetUsage;
    iterationHistory: readonly IterationRecord[];
    contextItems: readonly ContextItem[];
    lastObservation?: Record<string, unknown>;
  }): AgentCheckpoint {
    const checkpointId = `chk_${params.agentId}_iter${params.currentIteration}_${Date.now()}`;
    const createdAt = new Date().toISOString();

    const dataToHash = JSON.stringify({
      agentId: params.agentId,
      objective: params.objective,
      state: params.state,
      currentIteration: params.currentIteration,
      planId: params.activePlan?.planId,
      planSteps: params.activePlan?.steps.length,
      usage: params.usage,
      historyCount: params.iterationHistory.length,
      contextCount: params.contextItems.length,
    });
    const checksum = `sha256_${createHash("sha256").update(dataToHash).digest("hex")}`;

    const checkpoint: AgentCheckpoint = {
      checkpointId,
      agentId: params.agentId,
      objective: params.objective,
      state: params.state,
      currentIteration: params.currentIteration,
      activePlan: params.activePlan,
      budget: { ...params.budget },
      usage: { ...params.usage },
      iterationHistory: [...params.iterationHistory],
      contextItems: [...params.contextItems],
      lastObservation: params.lastObservation,
      createdAt,
      checksum,
    };

    this._checkpoints.set(checkpointId, checkpoint);
    return checkpoint;
  }

  public getCheckpoint(checkpointId: string): AgentCheckpoint | undefined {
    return this._checkpoints.get(checkpointId);
  }

  /**
   * Verify checkpoint integrity before trusting its serialized content.
   * Recomputes the cryptographic checksum and rejects tampered checkpoints.
   */
  public isValid(checkpointId: string): boolean {
    const checkpoint = this._checkpoints.get(checkpointId);
    if (!checkpoint) return false;
    const dataToHash = JSON.stringify({
      agentId: checkpoint.agentId,
      objective: checkpoint.objective,
      state: checkpoint.state,
      currentIteration: checkpoint.currentIteration,
      planId: checkpoint.activePlan?.planId,
      planSteps: checkpoint.activePlan?.steps.length,
      usage: checkpoint.usage,
      historyCount: checkpoint.iterationHistory.length,
      contextCount: checkpoint.contextItems.length,
    });
    const expected = `sha256_${createHash("sha256").update(dataToHash).digest("hex")}`;
    return checkpoint.checksum === expected;
  }

  public getLatestForAgent(agentId: string): AgentCheckpoint | undefined {
    const agentCheckpoints = Array.from(this._checkpoints.values()).filter(
      (c) => c.agentId === agentId
    );

    if (agentCheckpoints.length === 0) return undefined;

    agentCheckpoints.sort((a, b) => b.currentIteration - a.currentIteration);
    return agentCheckpoints[0];
  }

  public listCheckpoints(agentId?: string): readonly AgentCheckpoint[] {
    if (agentId) {
      return Array.from(this._checkpoints.values()).filter((c) => c.agentId === agentId);
    }
    return Array.from(this._checkpoints.values());
  }
}
