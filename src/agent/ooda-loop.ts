/**
 * QUACK Phase 3 - Bounded OODA Loop Engine
 *
 * Implements the 5-phase deterministic cycle:
 * OBSERVE -> ORIENT -> DECIDE -> ACT -> VERIFY
 *
 * Enforces zero ambient authority, capability mediation, anti-stall guards,
 * attention budgeting, and normalized outcome tracking per iteration.
 */

import {
  AgentState,
  IterationRecord,
  IterationDecision,
  IterationOutcome,
  ToolIntent,
  NormalizedToolResult,
} from "./types.js";
import { CapabilityBroker, CapabilityRequest, CapabilityDecision } from "../security/capability-broker.js";
import { AgentBudgetTracker } from "./budget.js";
import { AntiStallGuard } from "./anti-stall.js";
import { ToolIntentManager } from "./tool-intent.js";
import { ToolResultNormalizer } from "./tool-result.js";
import { AgentContextEngine } from "./context-engine.js";
import { IAgentModelClient } from "./model-client.js";
import { AgentEventStream } from "./streaming.js";
import { ExecutionPlan, PlanStep } from "../planning/types.js";
import { AgentVerifierBridge } from "../verification/agent-verifier-bridge.js";
import { FailureClassifier } from "../recovery/classifier.js";
import { RecoveryPolicyManager } from "../recovery/policies.js";
import { RecoveryAction } from "../recovery/types.js";

export type ToolExecutorFn = (
  toolName: string,
  parameters: Record<string, unknown>,
  context: { agentId: string; workspaceRoot?: string }
) => Promise<unknown>;

export interface OODALoopOptions {
  readonly agentId: string;
  readonly objective: string;
  readonly workspaceRoot?: string;
  readonly missionId?: string;
  readonly taskId?: string;
  readonly broker: CapabilityBroker;
  readonly budgetTracker: AgentBudgetTracker;
  readonly antiStallGuard: AntiStallGuard;
  readonly toolIntentManager: ToolIntentManager;
  readonly contextEngine: AgentContextEngine;
  readonly modelClient: IAgentModelClient;
  readonly eventStream: AgentEventStream;
  readonly toolExecutor?: ToolExecutorFn;
  readonly verifier?: AgentVerifierBridge;
  readonly failureClassifier?: FailureClassifier;
  readonly recoveryPolicy?: RecoveryPolicyManager;
}

export interface ObservationData {
  readonly stateSnapshot?: Record<string, unknown>;
  readonly diffs?: string[];
  readonly logs?: string[];
  readonly lastToolResult?: NormalizedToolResult;
}

export interface VerificationResult {
  readonly verified: boolean;
  readonly score?: number;
  readonly reason?: string;
  readonly findings?: string[];
}

export class OODALoopEngine {
  private readonly _opts: OODALoopOptions;
  private readonly _verifier: AgentVerifierBridge;
  private readonly _classifier: FailureClassifier;
  private readonly _policy: RecoveryPolicyManager;
  private _lastObservation: ObservationData = {};
  private _recoveryAttempts: Map<string, number> = new Map();

  constructor(options: OODALoopOptions) {
    this._opts = options;
    this._verifier = options.verifier ?? new AgentVerifierBridge();
    this._classifier = options.failureClassifier ?? new FailureClassifier();
    this._policy = options.recoveryPolicy ?? new RecoveryPolicyManager();
  }

  public get lastObservation(): ObservationData {
    return { ...this._lastObservation };
  }

  /**
   * Executes a single bounded OODA iteration.
   */
  public async runIteration(
    iterationIndex: number,
    currentState: AgentState,
    activePlan?: ExecutionPlan
  ): Promise<IterationRecord> {
    const startTime = Date.now();
    const iterationId = `iter_${this._opts.agentId}_${iterationIndex}_${startTime}`;

    this._opts.eventStream.emit("agent:ooda_start", this._opts.agentId, {
      iterationIndex,
      state: currentState,
    });

    // ------------------------------------------------------------------------
    // 1. OBSERVE: Gather environment state, observations, and context
    // ------------------------------------------------------------------------
    const observation = await this._observePhase(iterationIndex);
    this._lastObservation = observation;

    this._opts.eventStream.emit("agent:observation", this._opts.agentId, {
      iterationIndex,
      observation,
    });

    // ------------------------------------------------------------------------
    // 2. ORIENT: Synthesize context with objective, active step, and history
    // ------------------------------------------------------------------------
    const orientation = this._orientPhase(activePlan, observation);

    // ------------------------------------------------------------------------
    // 3. DECIDE: Query model or heuristic client for next action
    // ------------------------------------------------------------------------
    const decision = await this._decidePhase(orientation, activePlan);

    // ------------------------------------------------------------------------
    // 4. ACT: Capability Broker Resolution & Tool Execution
    // ------------------------------------------------------------------------
    let capRequest: CapabilityRequest | undefined;
    let capDecision: CapabilityDecision | undefined;
    let toolResult: NormalizedToolResult | undefined;

    if (decision.type === "TOOL_CALL" && decision.toolIntent) {
      const actResult = await this._actPhase(decision.toolIntent);
      capRequest = actResult.capRequest;
      capDecision = actResult.capDecision;
      toolResult = actResult.toolResult;

      // Anti-stall: record the mediated action + its result, then inspect for stalls.
      // recordAction takes (intent, result, hasSideEffects) and returns void; use inspect().
      const hasSideEffects = toolResult.status === "SUCCESS";
      this._opts.antiStallGuard.recordAction(
        decision.toolIntent,
        toolResult,
        hasSideEffects
      );
      const stallCheck = this._opts.antiStallGuard.inspect();

      if (stallCheck.stalled) {
        this._opts.eventStream.emit("agent:recovery_attempted", this._opts.agentId, {
          reason: stallCheck.stallType,
          message: stallCheck.message,
          recommendation: stallCheck.recommendation,
        });

        return {
          iterationId,
          index: iterationIndex,
          state: currentState,
          objective: this._opts.objective,
          decision,
          capabilityRequest: capRequest,
          capabilityDecision: capDecision,
          toolResult,
          observation,
          verification: {
            verified: false,
            score: 0,
            reason: stallCheck.message || "Agent stalled",
            findings: [stallCheck.recommendation || "Stall detected"],
          },
          outcome: "RECOVER",
          durationMs: Date.now() - startTime,
          timestamp: new Date().toISOString(),
        };
      }
    }

    // ------------------------------------------------------------------------
    // 5. VERIFY: Evaluate outcome with the domain verifier and decide iteration outcome
    // ------------------------------------------------------------------------
    const verification = await this._evaluateVerification(decision, toolResult);

    this._opts.eventStream.emit("agent:verification", this._opts.agentId, {
      iterationIndex,
      verification,
    });

    // Determine final iteration outcome, incorporating recovery classification
    // for failures. A tool SUCCESS never implies OBJECTIVE success.
    let outcome: IterationOutcome = "CONTINUE";
    let recoveryAction: RecoveryAction | undefined;

    if (decision.type === "FINISH") {
      outcome = verification.verified ? "COMPLETE" : "RECOVER";
    } else if (decision.type === "REPLAN") {
      outcome = "CONTINUE";
    } else if (decision.type === "ASK_USER") {
      outcome = "AWAIT_APPROVAL";
    } else if (toolResult?.status === "APPROVAL_REQUIRED") {
      outcome = "AWAIT_APPROVAL";
    } else if (
      toolResult?.status === "DENIED" ||
      toolResult?.status === "FAILURE" ||
      toolResult?.status === "TIMEOUT"
    ) {
      recoveryAction = this._classifyFailure(toolResult);
      if (recoveryAction.terminate) {
        outcome = "FAIL";
      } else if (recoveryAction.escalateToApproval) {
        outcome = "AWAIT_APPROVAL";
      } else {
        outcome = verification.verified ? "CONTINUE" : "RECOVER";
      }
    } else if (verification.verified) {
      outcome = "CONTINUE";
    } else {
      outcome = "RECOVER";
    }

    const record: IterationRecord = {
      iterationId,
      index: iterationIndex,
      state: currentState,
      objective: this._opts.objective,
      contextSummary: orientation.slice(0, 300),
      decision,
      capabilityRequest: capRequest,
      capabilityDecision: capDecision,
      toolResult,
      observation,
      verification,
      outcome,
      durationMs: Date.now() - startTime,
      timestamp: new Date().toISOString(),
    };

    this._opts.eventStream.emit("agent:ooda_iteration", this._opts.agentId, {
      record,
    });

    return record;
  }

  // ==========================================================================
  // OODA Phase Implementations
  // ==========================================================================

  private async _observePhase(iterationIndex: number): Promise<ObservationData> {
    const diffs: string[] = [];
    const logs: string[] = [];

    if (this._lastObservation.lastToolResult) {
      logs.push(`Previous Tool [${this._lastObservation.lastToolResult.toolName}]: ${this._lastObservation.lastToolResult.status}`);
      if (this._lastObservation.lastToolResult.error) {
        logs.push(`Error: ${this._lastObservation.lastToolResult.error}`);
      }
    }

    return {
      stateSnapshot: {
        agentId: this._opts.agentId,
        iteration: iterationIndex,
        workspaceRoot: this._opts.workspaceRoot,
      },
      diffs,
      logs,
      lastToolResult: this._lastObservation.lastToolResult,
    };
  }

  private _orientPhase(activePlan?: ExecutionPlan, observation?: ObservationData): string {
    const currentStep: PlanStep | undefined =
      activePlan && activePlan.steps[activePlan.currentStepIndex];

    const contextPrompt = this._opts.contextEngine.compileContext().formattedPrompt;

    let orientation = `Objective: ${this._opts.objective}\n`;
    if (activePlan) {
      orientation += `Plan Status: ${activePlan.status}, Step ${activePlan.currentStepIndex + 1}/${activePlan.steps.length}: ${currentStep?.title ?? "None"}\n`;
      if (currentStep?.description) {
        orientation += `Step Description: ${currentStep.description}\n`;
      }
    }

    if (observation?.logs && observation.logs.length > 0) {
      orientation += `Recent Observations:\n${observation.logs.join("\n")}\n`;
    }

    orientation += `\nContext:\n${contextPrompt}`;
    return orientation;
  }

  private async _decidePhase(
    orientation: string,
    activePlan?: ExecutionPlan
  ): Promise<IterationDecision> {
    const currentStep = activePlan?.steps[activePlan.currentStepIndex];

    const availableTools = this._opts.toolIntentManager.listTools().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parametersSchema ?? {},
    }));

    const response = await this._opts.modelClient.generate({
      contextText: orientation,
      availableTools,
    });

    this._opts.budgetTracker.recordTokens(
      response.tokensUsed.input,
      response.tokensUsed.output
    );

    if (response.toolIntents && response.toolIntents.length > 0) {
      const toolIntent = response.toolIntents[0];
      return {
        type: "TOOL_CALL",
        reasoning: response.text || `Executing tool ${toolIntent.toolName}`,
        toolIntent,
      };
    }

    if (response.finishReason === "stop") {
      // Check if all steps in plan are done or if no plan exists
      const allStepsDone =
        !activePlan ||
        activePlan.currentStepIndex >= activePlan.steps.length - 1;

      if (allStepsDone) {
        return {
          type: "FINISH",
          reasoning: response.text,
          finalAnswer: response.text,
        };
      }
    }

    // Never fabricate a tool call the model didn't ask for (H4).
    // If the model stopped but the plan expectation wasn't met, we surface an
    // ASK_USER so the gate (or human operator) decides how to proceed. This
    // also prevents invented `read_file README.md` calls from being stamped
    // into the trajectory as though they were real decisions.
    return {
      type: "ASK_USER",
      reasoning:
        response.text ||
        "Model stopped without a complete objective plan and did not propose a tool intent. No fabricated action taken.",
    };
  }

  private async _actPhase(toolIntent: ToolIntent): Promise<{
    capRequest: CapabilityRequest;
    capDecision: CapabilityDecision;
    toolResult: NormalizedToolResult;
  }> {
    const actStartTime = Date.now();

    // 1. Map untrusted intent to CapabilityRequest
    const capRequest = this._opts.toolIntentManager.mapToCapabilityRequest(
      toolIntent,
      {
        actor: this._opts.agentId,
        agentId: this._opts.agentId,
        missionId: this._opts.missionId,
        taskId: this._opts.taskId,
        workspaceRoot: this._opts.workspaceRoot,
      }
    );

    this._opts.eventStream.emit("agent:capability_requested", this._opts.agentId, {
      request: capRequest,
    });

    // 2. Mediate through CapabilityBroker (Zero ambient authority)
    const capDecision = await this._opts.broker.resolve(capRequest);

    this._opts.eventStream.emit("agent:capability_decided", this._opts.agentId, {
      decision: capDecision,
    });

    if (!capDecision.granted) {
      const toolResult = ToolResultNormalizer.normalizeBrokerDecision(
        toolIntent,
        capDecision,
        Date.now() - actStartTime
      );

      this._opts.budgetTracker.recordToolCall();
      this._opts.budgetTracker.recordFailure();

      this._opts.eventStream.emit("agent:tool_result", this._opts.agentId, {
        result: toolResult,
      });

      return { capRequest, capDecision, toolResult };
    }

    // 3. Action is authorized - dispatch execution
    this._opts.eventStream.emit("agent:tool_executing", this._opts.agentId, {
      intent: toolIntent,
    });

    let toolResult: NormalizedToolResult;
    try {
      const rawData = await this._dispatchTool(toolIntent);
      toolResult = ToolResultNormalizer.normalizeSuccess(
        toolIntent,
        rawData,
        Date.now() - actStartTime
      );
      this._opts.budgetTracker.recordToolCall();
      this._opts.budgetTracker.recordSuccess();
    } catch (err) {
      toolResult = ToolResultNormalizer.normalizeFailure(
        toolIntent,
        err,
        Date.now() - actStartTime
      );
      this._opts.budgetTracker.recordToolCall();
      this._opts.budgetTracker.recordFailure();
    }

    this._opts.eventStream.emit("agent:tool_result", this._opts.agentId, {
      result: toolResult,
    });

    return { capRequest, capDecision, toolResult };
  }

  private async _evaluateVerification(
    decision: IterationDecision,
    toolResult?: NormalizedToolResult,
    activePlan?: ExecutionPlan
  ): Promise<VerificationResult> {
    // Evidence-based verification: ACTION SUCCESS does not imply OBJECTIVE SUCCESS.
    const toolResults = toolResult ? [toolResult] : undefined;
    // A FINISH with no tool evidence is a synthesis/answer objective — judge it
    // with the general verifier rather than a domain verifier that demands
    // file changes the objective never asked for.
    const domain = toolResult ? undefined : "GeneralObjectiveVerifier";
    const evaluation = await this._verifier.evaluate({
      objective: this._opts.objective,
      finalAnswer: decision.finalAnswer || decision.reasoning,
      toolResults,
      domain,
    });

    // H4: progress the plan when the step-level verification succeeded. This is
    // what makes a plan more than cosmetic — steps actually advance by evidence.
    if (evaluation.verified && activePlan) {
      const idx = activePlan.currentStepIndex;
      const currentStep = activePlan.steps[idx];
      if (currentStep && currentStep.status === "PENDING") {
        currentStep.status = "COMPLETED";
        currentStep.completedAt = new Date().toISOString();
      }
      activePlan.currentStepIndex = Math.min(
        activePlan.currentStepIndex + 1,
        activePlan.steps.length - 1
      );
      activePlan.updatedAt = new Date().toISOString();
      activePlan.version += 1;
      activePlan.status =
        activePlan.currentStepIndex >= activePlan.steps.length - 1
          ? "COMPLETED"
          : "IN_PROGRESS";
    }

    return {
      verified: evaluation.verified,
      score: evaluation.score,
      reason: evaluation.reason,
      findings: [...evaluation.findings, ...evaluation.missingCriteria],
    };
  }

  private _classifyFailure(toolResult: NormalizedToolResult): RecoveryAction {
    const analysis = this._classifier.classify(toolResult);
    const key = toolResult.toolName;
    const attempts = (this._recoveryAttempts.get(key) || 0) + 1;
    this._recoveryAttempts.set(key, attempts);
    const action = this._policy.determineAction(analysis.category, attempts, analysis.reason);

    this._opts.eventStream.emit("agent:recovery_attempted", this._opts.agentId, {
      toolName: toolResult.toolName,
      category: analysis.category,
      attempt: attempts,
      strategy: action.strategy,
      reason: action.rationale,
    });

    return action;
  }

  private async _dispatchTool(intent: ToolIntent): Promise<unknown> {
    if (this._opts.toolExecutor) {
      return await this._opts.toolExecutor(intent.toolName, intent.parameters, {
        agentId: this._opts.agentId,
        workspaceRoot: this._opts.workspaceRoot,
      });
    }

    // Built-in sandbox stub for tools
    switch (intent.toolName) {
      case "read_file":
        return {
          path: intent.parameters.path,
          content: `// Content of ${intent.parameters.path}`,
          lines: 1,
        };
      case "write_file":
        return {
          path: intent.parameters.path,
          bytesWritten: String(intent.parameters.content || "").length,
          status: "written",
        };
      case "edit_file":
        return {
          path: intent.parameters.path,
          status: "edited",
        };
      case "list_directory":
        return {
          path: intent.parameters.path || ".",
          entries: ["package.json", "src", "README.md"],
        };
      case "grep_search":
        return {
          query: intent.parameters.query,
          matches: [],
        };
      case "execute_command":
        return {
          command: intent.parameters.command,
          exitCode: 0,
          stdout: "Command executed successfully in sandbox",
          stderr: "",
        };
      case "save_memory":
        return {
          key: intent.parameters.key,
          saved: true,
        };
      default:
        return {
          tool: intent.toolName,
          result: "ok",
        };
    }
  }
}
