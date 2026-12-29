/**
 * QUACK Phase 3 - Authoritative Agent Orchestrator
 *
 * The single authoritative entrypoint governing agent lifecycle, state machine transitions,
 * capability mediation, budget enforcement, anti-stall guards, context attention,
 * OODA loop execution, checkpoints, and cold resumption.
 */

import {
  AgentState,
  ResourceBudget,
  DEFAULT_AGENT_BUDGET,
  IterationRecord,
  AgentExecutionResult,
  AgentEvent,
} from "./types.js";
import { AgentStateMachine } from "./state-machine.js";
import {
  CapabilityBroker,
  PermissionBackedCapabilityBroker,
} from "../security/capability-broker.js";
import { AllowListPermissionPolicy, RiskAwareApprovalPolicy, type ApprovalCallback, type Permission } from "../security/index.js";
import { AgentBudgetTracker } from "./budget.js";
import { AntiStallGuard } from "./anti-stall.js";
import { ToolIntentManager, ToolDefinition } from "./tool-intent.js";
import { AgentContextEngine, ContextItem } from "./context-engine.js";
import { AgentMemoryBridge } from "./memory-bridge.js";
import { AgentCheckpointEngine } from "./checkpoint.js";
import { AgentResumeManager } from "./resume.js";
import { IAgentModelClient, DefaultAgentModelClient } from "./model-client.js";
import { AgentEventStream } from "./streaming.js";
import { OODALoopEngine, ToolExecutorFn } from "./ooda-loop.js";
import { ExecutionPlan } from "../planning/types.js";

/**
 * Redacts likely credential material from arbitrary content before it is
 * persisted into a checkpoint. Covers common token/key formats and the
 * "password = ..." family. Applied to every field of the checkpoint call.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(sk|pk|ak|rk|ghp|gho|ghs|xoxb|xoxa|xoxp|xoxs|xoxe|xoxe|xoxm)_[A-Za-z0-9_]{12,}\b/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:password|passwd|api[_-]?key|secret|client[_-]?secret|authorization|bearer|token)\s*[=:]\s*["']?[^\s"']{6,}["']?/gi,
  /\bBearer\s+[A-Za-z0-9_\-\.]{20,}\b/gi,
];

function redactSecretInText(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) out = out.replace(p, "[REDACTED]");
  return out;
}

/**
 * Deep-walk any structured value and redact secret-bearing strings, preserving
 * the object shape. Applied to everything handed to the checkpoint engine.
 */
function redactDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecretInText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Broker for the agent runtime. Fail-closed by default: read-only permissions
 * are auto-approved; `workspace.write` is in the allow list but is NOT low-risk,
 * so every write needs an explicit approval from the wired approver. With no
 * approver (the default), every write is denied. Permission expansion (e.g.
 * terminal.execute) must come from an explicitly configured broker or approval
 * flow, never ambiently from a model-generated intent.
 */
export function createAgentBroker(approver?: ApprovalCallback): CapabilityBroker {
  const allowed: readonly Permission[] = [
    "workspace.read",
    "filesystem.read.external",
    "git.read",
    "memory.read",
    "memory.write",
    "workspace.write",
  ];
  return new PermissionBackedCapabilityBroker(
    new RiskAwareApprovalPolicy(allowed, approver, { autoApproveLow: true })
  );
}

function createDefaultBroker(): CapabilityBroker {
  return createAgentBroker(undefined);
}

export interface AgentOrchestratorOptions {
  readonly agentId?: string;
  readonly workspaceRoot?: string;
  readonly missionId?: string;
  readonly taskId?: string;
  readonly budget?: Partial<ResourceBudget>;
  readonly broker?: CapabilityBroker;
  readonly modelClient?: IAgentModelClient;
  readonly toolExecutor?: ToolExecutorFn;
  readonly tools?: readonly ToolDefinition[];
  readonly maxContextTokens?: number;
}

export class AgentOrchestrator {
  private readonly _agentId: string;
  private readonly _workspaceRoot?: string;
  private readonly _missionId?: string;
  private readonly _taskId?: string;

  // Subsystems
  private readonly _broker: CapabilityBroker;
  private readonly _budgetTracker: AgentBudgetTracker;
  private readonly _antiStallGuard: AntiStallGuard;
  private readonly _toolIntentManager: ToolIntentManager;
  private readonly _contextEngine: AgentContextEngine;
  private readonly _memoryBridge: AgentMemoryBridge;
  private readonly _checkpointEngine: AgentCheckpointEngine;
  private readonly _modelClient: IAgentModelClient;
  private readonly _eventStream: AgentEventStream;
  private readonly _toolExecutor?: ToolExecutorFn;

  // Runtime State
  private _state: AgentState = "IDLE";
  private _objective: string = "";
  private _activePlan?: ExecutionPlan;
  private _iterationHistory: IterationRecord[] = [];
  private _cancelled: boolean = false;
  private _cancelReason?: string;

  // Canonical state machine (single authority for legal transitions)
  private readonly _stateMachine = new AgentStateMachine();

  constructor(options?: AgentOrchestratorOptions) {
    this._agentId = options?.agentId || `agent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this._workspaceRoot = options?.workspaceRoot;
    this._missionId = options?.missionId;
    this._taskId = options?.taskId;

    this._broker = options?.broker || createDefaultBroker();
    this._budgetTracker = new AgentBudgetTracker(options?.budget);
    this._antiStallGuard = new AntiStallGuard();
    this._toolIntentManager = new ToolIntentManager();
    this._contextEngine = new AgentContextEngine(
      options?.maxContextTokens ? { maxTokens: options.maxContextTokens } : {}
    );
    this._memoryBridge = new AgentMemoryBridge();
    this._checkpointEngine = new AgentCheckpointEngine();
    this._modelClient = options?.modelClient || new DefaultAgentModelClient();
    this._eventStream = new AgentEventStream();
    this._toolExecutor = options?.toolExecutor;

    // Register any custom tool definitions
    if (options?.tools) {
      for (const tool of options.tools) {
        this._toolIntentManager.registerTool(tool);
      }
    }
  }

  // ==========================================================================
  // Public Accessors
  // ==========================================================================

  public get agentId(): string {
    return this._agentId;
  }

  public get state(): AgentState {
    return this._state;
  }

  public get objective(): string {
    return this._objective;
  }

  public get budgetTracker(): AgentBudgetTracker {
    return this._budgetTracker;
  }

  public get contextEngine(): AgentContextEngine {
    return this._contextEngine;
  }

  public get memoryBridge(): AgentMemoryBridge {
    return this._memoryBridge;
  }

  public get checkpointEngine(): AgentCheckpointEngine {
    return this._checkpointEngine;
  }

  public get toolIntentManager(): ToolIntentManager {
    return this._toolIntentManager;
  }

  public get broker(): CapabilityBroker {
    return this._broker;
  }

  public get events(): AgentEventStream {
    return this._eventStream;
  }

  public subscribe(listener: (event: AgentEvent) => void | Promise<void>): () => void {
    return this._eventStream.subscribe(listener);
  }

  // ==========================================================================
  // State Machine Management
  // ==========================================================================

  /**
   * Delegates legality to the canonical AgentStateMachine and keeps agents'
   * observed state in sync. All 12 states are driven by the OODA loop.
   */
  private _transitionTo(newState: AgentState, reason?: string): void {
    // AgentStateMachine throws InvalidStateTransitionError on illegal transitions;
    // we rely on it as the single authority for the 12-state transition table.
    this._stateMachine.transition(newState, reason);
    const previousState = this._state;
    this._state = newState;

    this._eventStream.emit("agent:state_change", this._agentId, {
      fromState: previousState,
      toState: newState,
      reason,
    });
  }

  // ==========================================================================
  // Execution Lifecycle
  // ==========================================================================

  /**
   * Primary entry point: Executes a user objective from start to finish.
   */
  public async executeObjective(
    objective: string,
    initialContext?: readonly ContextItem[],
    plan?: ExecutionPlan
  ): Promise<AgentExecutionResult> {
    const startTime = Date.now();
    this._objective = objective;
    this._activePlan = plan;
    this._cancelled = false;
    this._cancelReason = undefined;
    this._iterationHistory = [];

    this._eventStream.emit("agent:started", this._agentId, {
      agentId: this._agentId,
      objective,
      missionId: this._missionId,
      taskId: this._taskId,
    });

    try {
      // 1. UNDERSTAND
      this._transitionTo("UNDERSTANDING", "Analyzing objective");
      this._contextEngine.addSystemDirective(
        `Agent ${this._agentId} initialized to achieve objective: ${objective}`
      );
      this._contextEngine.addUserPrompt(objective);

      if (initialContext) {
        for (const item of initialContext) {
          this._contextEngine.addItem(item);
        }
      }

      // Load relevant memories safely into context (memory is supporting context, never authority)
      const memories = await this._memoryBridge.recall({
        text: objective,
        maxResults: 5,
      });
      for (const memory of memories) {
        this._contextEngine.addRecalledMemory(
          memory.key,
          memory.sanitizedContent,
          memory.score
        );
      }

      // 2. CONTEXT_BUILDING
      this._transitionTo("CONTEXT_BUILDING", "Synthesizing environment context");
      if (this._workspaceRoot) {
        this._contextEngine.addObservation(
          `Workspace root is configured at: ${this._workspaceRoot}`
        );
      }

      // 3. PLANNING (if plan provided or needed)
      if (this._activePlan) {
        this._transitionTo("PLANNING", "Attaching execution plan");
        this._contextEngine.addSystemDirective(
          `Executing under structured plan with ${this._activePlan.steps.length} steps: ${this._activePlan.objective}`
        );
      }

      // 4. EXECUTE & OODA LOOP
      this._transitionTo("EXECUTING", "Entering bounded OODA execution loop");

      const oodaEngine = new OODALoopEngine({
        agentId: this._agentId,
        objective: this._objective,
        workspaceRoot: this._workspaceRoot,
        missionId: this._missionId,
        taskId: this._taskId,
        broker: this._broker,
        budgetTracker: this._budgetTracker,
        antiStallGuard: this._antiStallGuard,
        toolIntentManager: this._toolIntentManager,
        contextEngine: this._contextEngine,
        modelClient: this._modelClient,
        eventStream: this._eventStream,
        toolExecutor: this._toolExecutor,
      });

      let iterationIndex = 0;
      let finalAnswer: string | undefined;

      while (!this._cancelled) {
        iterationIndex += 1;
        this._budgetTracker.recordIteration();

        // Check multi-dimensional budget
        const budgetCheck = this._budgetTracker.checkBudget();
        if (budgetCheck.exceeded) {
          this._transitionTo("FAILED", `Budget exceeded: ${budgetCheck.message}`);
          this._eventStream.emit("agent:budget_exceeded", this._agentId, {
            reason: budgetCheck.reason!,
            currentUsage: budgetCheck.currentUsage,
            budget: budgetCheck.budget,
          });

          return this._buildResult(startTime, false, `Budget exceeded: ${budgetCheck.message}`);
        }

        // Drive the canonical 12-state machine explicitly through the OODA cycle:
        // EXECUTING → OBSERVING → VERIFYING → (continue / recover / complete / fail).
        // The OODA engine does the observe/orient/decide/act/verify phases internally;
        // the orchestrator mirrors the observable boundary states so the machine
        // transitions stay legal and observable.
        if (this._state === "EXECUTING") {
          this._transitionTo("OBSERVING", "OODA iteration start");
        }

        // Run single bounded OODA iteration
        const iterationRecord = await oodaEngine.runIteration(
          iterationIndex,
          this._state,
          this._activePlan
        );

        this._iterationHistory.push(iterationRecord);

        if (this._state === "OBSERVING") {
          this._transitionTo("VERIFYING", "OODA verify phase");
        }

        // Cancellation requested during the iteration must interrupt now.
        if (this._cancelled) {
          break;
        }

        // Record iteration in context
        if (iterationRecord.toolResult) {
          this._contextEngine.addToolResult(
            iterationRecord.toolResult.toolName,
            iterationRecord.toolResult.rawOutput ||
              JSON.stringify(iterationRecord.toolResult.data || ""),
            iterationRecord.toolResult.status
          );
        }

        // Save deterministic checkpoint after every iteration. Deep redaction is
        // applied inside the checkpoint engine as well; we apply at the call site
        // to keep the pattern DRY and defensive.
        this._checkpointEngine.createCheckpoint({
          agentId: this._agentId,
          objective: redactDeep(this._objective),
          state: this._state,
          currentIteration: iterationIndex,
          activePlan: this._activePlan as ExecutionPlan | undefined,
          budget: redactDeep(this._budgetTracker.budget),
          usage: redactDeep(this._budgetTracker.usage),
          iterationHistory: redactDeep(this._iterationHistory),
          contextItems: redactDeep(this._contextEngine.getAllItems()),
          lastObservation: redactDeep(iterationRecord.observation?.stateSnapshot),
        });

        // Handle iteration outcome
        if (iterationRecord.outcome === "COMPLETE") {
          finalAnswer =
            iterationRecord.decision.finalAnswer ||
            iterationRecord.decision.reasoning ||
            "Objective completed successfully";

          this._transitionTo("COMPLETED", "Objective reached");
          this._eventStream.emit("agent:completed", this._agentId, {
            finalAnswer,
            totalIterations: iterationIndex,
            totalDurationMs: Date.now() - startTime,
          });

          return this._buildResult(startTime, true, undefined, finalAnswer);
        }

        if (iterationRecord.outcome === "AWAIT_APPROVAL") {
          this._transitionTo("AWAITING_APPROVAL", "Pending human approval grant");
          return this._buildResult(
            startTime,
            false,
            "Execution suspended awaiting human approval",
            undefined
          );
        }

        if (iterationRecord.outcome === "FAIL") {
          this._transitionTo("FAILED", "Iteration failed fatally");
          return this._buildResult(startTime, false, "Execution failed during iteration");
        }

        if (iterationRecord.outcome === "RECOVER") {
          this._transitionTo("RECOVERING", "Attempting error recovery and adaptation");

          // H4: if the failed tool's recovery analysis says REPLAN_STEP, use the
          // RePlanner to revise the plan. Otherwise keep the same plan.
          if (this._activePlan && iterationRecord.toolResult) {
            const { FailureClassifier } = await import("../recovery/classifier.js");
            const analysis = new FailureClassifier().classify(iterationRecord.toolResult);
            if (analysis.recommendedStrategy === "REPLAN_STEP") {
              const { RePlanner } = await import("../planning/re-planner.js");
              const rp = new RePlanner();
              const failedStep = this._activePlan.steps[this._activePlan.currentStepIndex];
              this._activePlan = rp.replan(this._activePlan, {
                reason: analysis.reason,
                failedStepId: failedStep?.id,
                newSteps: [{
                  title: "[Recovery] Diagnose and adapt approach",
                  description: analysis.reason,
                  toolHints: [...(failedStep?.toolHints ?? ["read_file"])],
                }],
              });
              this._contextEngine.addObservation(
                `Plan re-planned (v${this._activePlan.version}): ${analysis.reason}`
              );
            }
          }

          this._contextEngine.addObservation(
            "Recovery mode: Previous action failed. Assess failure and formulate recovery strategy."
          );
          // Transition back to executing for next attempt
          this._transitionTo("EXECUTING", "Resuming execution after recovery orientation");
        }
      }

      // Loop exited via cancellation
      this._transitionTo("CANCELLED", this._cancelReason || "Execution cancelled by user");
      this._eventStream.emit("agent:cancelled", this._agentId, {
        reason: this._cancelReason || "User cancelled",
      });

      return this._buildResult(startTime, false, this._cancelReason || "Cancelled");
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (this._state !== "FAILED" && this._state !== "CANCELLED") {
        this._transitionTo("FAILED", errMsg);
      }
      this._eventStream.emit("agent:failed", this._agentId, {
        reason: "FATAL_ERROR",
        message: errMsg,
      });

      return this._buildResult(startTime, false, errMsg);
    }
  }

  /**
   * Resumes execution from an existing deterministic checkpoint.
   * Integrity is verified via the checkpoint's SHA-256 checksum before restoring.
   */
  public async resumeFromCheckpoint(checkpointId: string): Promise<AgentExecutionResult> {
    const checkpoint = this._checkpointEngine.getCheckpoint(checkpointId);
    if (!checkpoint) {
      throw new Error(`Checkpoint not found: ${checkpointId}`);
    }

    // Integrity + provenance gate before trusting a checkpoint (F3).
    const rehydrated = AgentResumeManager.resumeFromCheckpoint(
      checkpoint,
      this._checkpointEngine
    );
    this._objective = rehydrated.objective;
    this._activePlan = rehydrated.activePlan;
    this._iterationHistory = [...rehydrated.iterationHistory];
    this._state = "IDLE";

    // Restore budget usage so limits still hold on continue.
    // (The existing tracker is reused; its budget config remains in place,
    // but the usage counters are not overwritten.)
    // The resume() function returns a fully-hydrated budget tracker; we reuse
    // its counters by mirroring the usage snapshot onto the live tracker.
    // (We deliberately do not swap the tracker field to avoid breaking the
    // readonly contract on the live orchestrator instance.)
    this._budgetTracker.mirrorUsage(rehydrated.budgetTracker.usage);

    // Load rehydrated context into context engine
    this._contextEngine.clear();
    for (const item of rehydrated.contextEngine.getAllItems()) {
      this._contextEngine.addItem(item);
    }

    return this.executeObjective(this._objective);
  }

  /**
   * Cancels the active execution loop.
   */
  public cancel(reason?: string): void {
    this._cancelled = true;
    this._cancelReason = reason;
  }

  // ==========================================================================
  // Helper Methods
  // ==========================================================================

  private _buildResult(
    startTime: number,
    success: boolean,
    error?: string,
    finalAnswer?: string
  ): AgentExecutionResult {
    const totalToolCalls = this._iterationHistory.reduce(
      (acc, it) => acc + (it.toolResult ? 1 : 0),
      0
    );
    const latestCheckpoint = this._checkpointEngine.getLatestForAgent(this._agentId);

    return {
      agentId: this._agentId,
      objective: this._objective,
      state: this._state,
      success,
      finalAnswer,
      error,
      iterations: [...this._iterationHistory],
      totalIterations: this._iterationHistory.length,
      totalToolCalls,
      totalDurationMs: Date.now() - startTime,
      tokensUsed: this._budgetTracker.usage.tokensUsed,
      planId: this._activePlan?.planId,
      checkpointId: latestCheckpoint?.checkpointId,
    };
  }
}
