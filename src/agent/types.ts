/**
 * QUACK Phase 3 - Agentic Execution Engine: Types & Contracts
 *
 * Defines core types for the 12-state agent state machine, OODA loop,
 * tool intent/result models, resource budgets, iteration records, and streaming events.
 */

import type { JsonObject, JsonValue } from "../core/types.js";
import type { CapabilityRequest, CapabilityDecision } from "../security/capability-broker.js";

// ============================================================================
// 12-State Agent State Machine
// ============================================================================

export type AgentState =
  | "IDLE"
  | "UNDERSTANDING"
  | "CONTEXT_BUILDING"
  | "PLANNING"
  | "EXECUTING"
  | "OBSERVING"
  | "VERIFYING"
  | "RECOVERING"
  | "AWAITING_APPROVAL"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export const AGENT_STATES: readonly AgentState[] = [
  "IDLE",
  "UNDERSTANDING",
  "CONTEXT_BUILDING",
  "PLANNING",
  "EXECUTING",
  "OBSERVING",
  "VERIFYING",
  "RECOVERING",
  "AWAITING_APPROVAL",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;

export const TERMINAL_AGENT_STATES: ReadonlySet<AgentState> = new Set<AgentState>([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

export interface StateTransitionEvent {
  readonly fromState: AgentState;
  readonly toState: AgentState;
  readonly timestamp: string;
  readonly reason?: string;
  readonly metadata?: Record<string, unknown>;
}

// ============================================================================
// Resource Budgets & Tracking
// ============================================================================

export interface ResourceBudget {
  readonly maxIterations: number;
  readonly maxToolCalls: number;
  readonly maxWallClockMs: number;
  readonly maxTokens: number;
  readonly maxConsecutiveFailures: number;
}

export const DEFAULT_AGENT_BUDGET: ResourceBudget = {
  maxIterations: 30,
  maxToolCalls: 100,
  maxWallClockMs: 15 * 60 * 1000, // 15 minutes
  maxTokens: 500_000,
  maxConsecutiveFailures: 3,
};

export interface BudgetUsage {
  iterations: number;
  toolCalls: number;
  wallClockMs: number;
  tokensUsed: number;
  consecutiveFailures: number;
  startTime: number;
}

export type BudgetBreachReason =
  | "MAX_ITERATIONS_EXCEEDED"
  | "MAX_TOOL_CALLS_EXCEEDED"
  | "MAX_WALL_CLOCK_EXCEEDED"
  | "MAX_TOKENS_EXCEEDED"
  | "MAX_CONSECUTIVE_FAILURES_EXCEEDED";

// ============================================================================
// Tool Intent & Normalized Tool Result
// ============================================================================

export interface ToolIntent {
  readonly intentId: string;
  readonly toolName: string;
  readonly parameters: Record<string, unknown>;
  readonly rationale?: string;
  readonly expectedOutcome?: string;
}

export type ToolResultStatus =
  | "SUCCESS"
  | "FAILURE"
  | "DENIED"
  | "APPROVAL_REQUIRED"
  | "TIMEOUT"
  | "CANCELLED"
  | "PARTIAL"
  | "UNAVAILABLE";

export interface NormalizedToolResult {
  readonly intentId: string;
  readonly toolName: string;
  readonly status: ToolResultStatus;
  readonly data?: unknown;
  readonly error?: string;
  readonly rawOutput?: string;
  readonly executionTimeMs: number;
  readonly capabilityDecision?: CapabilityDecision;
  readonly metadata?: Record<string, unknown>;
}

// ============================================================================
// OODA Loop & Iteration Records
// ============================================================================

export type OODAPhase = "OBSERVE" | "ORIENT" | "DECIDE" | "ACT" | "VERIFY";

export type IterationOutcome =
  | "CONTINUE"
  | "COMPLETE"
  | "RECOVER"
  | "AWAIT_APPROVAL"
  | "FAIL"
  | "CANCEL";

export interface IterationDecision {
  readonly type: "TOOL_CALL" | "REPLAN" | "FINISH" | "ASK_USER" | "WAIT";
  readonly reasoning: string;
  readonly toolIntent?: ToolIntent;
  readonly finalAnswer?: string;
}

export interface IterationRecord {
  readonly iterationId: string;
  readonly index: number;
  readonly state: AgentState;
  readonly objective: string;
  readonly contextSummary?: string;
  readonly decision: IterationDecision;
  readonly capabilityRequest?: CapabilityRequest;
  readonly capabilityDecision?: CapabilityDecision;
  readonly toolResult?: NormalizedToolResult;
  readonly observation?: {
    readonly stateSnapshot?: Record<string, unknown>;
    readonly diffs?: string[];
    readonly logs?: string[];
  };
  readonly verification?: {
    readonly verified: boolean;
    readonly score?: number;
    readonly reason?: string;
    readonly findings?: string[];
  };
  readonly outcome: IterationOutcome;
  readonly durationMs: number;
  readonly timestamp: string;
}

// ============================================================================
// Agent Events & Streaming
// ============================================================================

export type AgentEventType =
  | "agent:started"
  | "agent:state_change"
  | "agent:budget_exceeded"
  | "agent:understanding"
  | "agent:plan_created"
  | "agent:plan_updated"
  | "agent:ooda_start"
  | "agent:ooda_iteration"
  | "agent:tool_intent"
  | "agent:capability_requested"
  | "agent:capability_decided"
  | "agent:tool_executing"
  | "agent:tool_result"
  | "agent:observation"
  | "agent:verification"
  | "agent:recovery_attempted"
  | "agent:approval_required"
  | "agent:approval_granted"
  | "agent:approval_denied"
  | "agent:checkpoint_saved"
  | "agent:completed"
  | "agent:failed"
  | "agent:cancelled"
  | "agent:token";

export interface AgentEvent {
  readonly type: AgentEventType;
  readonly agentId: string;
  readonly sessionId?: string;
  readonly missionId?: string;
  readonly timestamp: string;
  readonly data: Record<string, unknown>;
}

export type AgentEventListener = (event: AgentEvent) => void | Promise<void>;

// ============================================================================
// Agent Configuration & Session
// ============================================================================

export interface AgentConfig {
  readonly agentId: string;
  readonly name?: string;
  readonly role?: string;
  readonly model?: string;
  readonly systemPrompt?: string;
  readonly budget?: Partial<ResourceBudget>;
  readonly workspaceRoot?: string;
  readonly missionId?: string;
  readonly autoApproveSafeActions?: boolean;
  readonly domainVerifier?: string;
}

export interface AgentExecutionResult {
  readonly agentId: string;
  readonly objective: string;
  readonly state: AgentState;
  readonly success: boolean;
  readonly finalAnswer?: string;
  readonly iterations: IterationRecord[];
  readonly totalIterations: number;
  readonly totalToolCalls: number;
  readonly totalDurationMs: number;
  readonly tokensUsed: number;
  readonly error?: string;
  readonly planId?: string;
  readonly checkpointId?: string;
}
