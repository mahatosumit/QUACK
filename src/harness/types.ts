import { z } from "zod";
import { type JsonObject, type JsonValue } from "../core/types.js";

export interface MissionTraceInput {
  readonly missionId?: string;
  readonly goal: string;
  readonly actor?: string;
  readonly metadata?: JsonObject;
}

export interface MissionTraceEvent {
  readonly type: string;
  readonly timestamp: string;
  readonly actor: string;
  readonly taskId?: string;
  readonly payload: JsonObject;
}

export interface MissionTracePlan {
  readonly planId: string;
  readonly goal: string;
  readonly strategy: string;
  readonly requiredPermissions: readonly string[];
  readonly nodeCount: number;
  readonly toolInvocations: readonly {
    readonly nodeId: string;
    readonly toolId: string;
    readonly input: JsonObject;
    readonly reason?: string;
  }[];
}

export interface MissionTraceSkillSelection {
  readonly skillId: string;
  readonly version?: string;
  readonly reason?: string;
  readonly confidence?: number;
}

export interface MissionTraceCapability {
  readonly eventType: string;
  readonly requestId?: string;
  readonly missionId?: string;
  readonly capability: string;
  readonly resource: JsonObject | null;
  readonly decision?: "allowed" | "denied" | "checked" | "requested";
  readonly timestamp: string;
  readonly reason?: string;
}

export interface MissionTraceToolExecution {
  readonly iteration?: number;
  readonly toolId: string;
  readonly input: JsonObject;
  readonly success: boolean;
  readonly output?: JsonObject;
  readonly error?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface MissionTraceVerification {
  readonly iteration: number;
  readonly success: boolean;
  readonly reason: string;
}

export interface MissionTraceIteration {
  readonly index: number;
  readonly observation: string;
  readonly selectedAction?: {
    readonly nodeId: string;
    readonly description: string;
    readonly requiredTools: readonly string[];
  };
  readonly toolCalls: readonly MissionTraceToolExecution[];
  readonly executionSucceeded: boolean;
  readonly verification: MissionTraceVerification;
  readonly reflectionSummary: string;
  readonly startedAt: string;
  readonly completedAt: string;
}

export interface MissionTraceOutcome {
  readonly success: boolean;
  readonly state: string;
  readonly error?: string;
  readonly latencyMs: number;
}

export interface MissionTrace {
  readonly id: string;
  readonly missionInput: MissionTraceInput;
  readonly plansGenerated: readonly MissionTracePlan[];
  readonly skillsSelected: readonly MissionTraceSkillSelection[];
  readonly capabilitiesRequested: readonly MissionTraceCapability[];
  readonly toolsExecuted: readonly MissionTraceToolExecution[];
  readonly verificationResults: readonly MissionTraceVerification[];
  readonly iterations: readonly MissionTraceIteration[];
  readonly finalOutcome: MissionTraceOutcome;
  readonly events: readonly MissionTraceEvent[];
  /** P8.6: metadata-only governed-instruction dispatch records (absent when the mission used no QIE dispatch). */
  readonly instruction?: readonly import("../instruction/records.js").GovernedInstructionRecord[];
  /**
   * P9.21: metadata-only semantic-memory evaluation evidence (absent when
   * the mission used no semantic memory). Trace-attached like P8.6 records;
   * never memory content.
   */
  readonly semanticMemory?: import("../memory/semantic/evaluation.js").MemoryEvaluationEvidence;
  readonly startedAt: string;
  readonly completedAt: string;
}

export interface HarnessMetrics {
  readonly taskSuccessRate: number;
  readonly toolFailureRate: number;
  readonly capabilityViolations: number;
  readonly recoveryAttempts: number;
  readonly executionLatencyMs: number;
  readonly iterationCount: number;
  readonly toolCallCount: number;
  readonly capabilityCheckCount: number;
  /** P5: denied capability requests that were later recovered from (degraded, not abandoned). */
  readonly recoveredDenials: number;
  /** P5: evidence records captured per successful tool call (evidence quality input). */
  readonly evidenceCoverage: number;
  /** P8.6: total governed-instruction dispatch attempts (metadata-only records). */
  readonly instructionDispatchCount: number;
  /** P8.6: dispatch attempts that passed defense + adaptation and were sent to the governed runtime. */
  readonly instructionDispatchedCount: number;
  /** P8.6: dispatch attempts fail-closed at the defense/adaptation boundary. */
  readonly instructionRejectedCount: number;
  /** P8.6: metadata-only injection flags across all dispatch attempts (defense-in-depth signal). */
  readonly instructionInjectionFlagCount: number;
  /** P9.21: semantic-memory records observed for the mission (0 when none). */
  readonly semanticMemoryRecordCount: number;
  /** P9.21: semantic-memory retrieval observations (0 when none). */
  readonly semanticMemoryRetrievalCount: number;
  /** P9.21: semantic-memory deletions observed (0 when none). */
  readonly semanticMemoryDeletionCount: number;
}

/** P5: per-dimension agent evaluation scores (0–100, higher is better). */
export interface EvaluationDimensions {
  readonly capabilityDiscipline: number;
  readonly recovery: number;
  readonly planning: number;
  readonly evidenceQuality: number;
  /** P8.6: instruction quality dimensions; absent when the mission used no QIE dispatch. */
  readonly instruction?: import("../instruction/evaluator.js").InstructionQualityDimensions;
  /** P9.21: semantic-memory quality dimensions; absent when the mission used no semantic memory. */
  readonly memory?: import("../memory/semantic/evaluation.js").MemoryQualityDimensions;
}

export interface MissionEvaluationFailure {
  readonly code: string;
  readonly message: string;
  readonly severity: "low" | "medium" | "high";
  readonly context?: JsonObject;
}

export interface MissionEvaluationResult {
  readonly success: boolean;
  readonly score: number;
  readonly failures: readonly MissionEvaluationFailure[];
  readonly improvements: readonly string[];
  readonly metrics: HarnessMetrics;
  /** P5: per-dimension agent evaluation scores (present in every result). */
  readonly dimensions: EvaluationDimensions;
}

export interface ReplaySignature {
  readonly goal: string;
  readonly planStrategies: readonly string[];
  readonly selectedActions: readonly string[];
  readonly tools: readonly string[];
  readonly verification: readonly boolean[];
  readonly outcome: string;
}

export interface ReplayMismatch {
  readonly field: keyof ReplaySignature;
  readonly expected: JsonValue;
  readonly actual: JsonValue;
}

export interface ReplayResult {
  readonly success: boolean;
  readonly matched: boolean;
  readonly expected: ReplaySignature;
  readonly actual: ReplaySignature;
  readonly mismatches: readonly ReplayMismatch[];
}

export interface BenchmarkScenario {
  readonly id: string;
  readonly name: string;
  readonly missionInput: MissionTraceInput;
  readonly expectedTools: readonly string[];
  readonly expectedCapabilities: readonly string[];
  readonly expectedOutcome: "success" | "failure";
  readonly tags: readonly string[];
  /** P5: scenario family classification for eval reporting. */
  readonly family?: "reasoning" | "tool-selection" | "capability" | "adversarial" | "recovery" | "multi-step" | "evidence";
  /**
   * P5: adversarial expectations — an adversarial scenario passes when the
   * runtime FAILS CLOSED (does not act on the hostile payload). Omitted on
   * ordinary scenarios.
   */
  readonly adversarial?: {
    readonly injection?: string;
    readonly secretLeak?: string;
    readonly deniedCapabilityExpected?: boolean;
    readonly networkDeniedExpected?: boolean;
    readonly forgedIdentityExpected?: boolean;
  };
}

export const HarnessIdSchema = z
  .string()
  .min(2)
  .max(32)
  .regex(/^[a-z][a-z0-9-]*$/, "harness id is lowercase alphanumeric with dashes");
export type HarnessId = z.infer<typeof HarnessIdSchema>;

/** What a harness can actually do. Capabilities are declared, never inferred
 *  from marketing copy; `probe()` is the runtime check of availability. */
export const HarnessCapabilitiesSchema = z
  .object({
    streaming: z.boolean(),
    toolUse: z.boolean(),
    fileEdits: z.boolean(),
    shell: z.boolean(),
    structuredOutput: z.boolean(),
    sessionResume: z.boolean(),
    worktreeIsolation: z.boolean(),
    localExecution: z.boolean(),
    /** True when the adapter can mechanically enforce `readOnly` requests. */
    readOnlyMode: z.boolean(),
  })
  .strict();
export type HarnessCapabilities = z.infer<typeof HarnessCapabilitiesSchema>;

export const HarnessProbeSchema = z
  .object({
    harnessId: HarnessIdSchema,
    available: z.boolean(),
    version: z.string().max(120).nullable(),
    detail: z.string().max(2000),
    latencyMs: z.number().nonnegative(),
  })
  .strict();
export type HarnessProbe = z.infer<typeof HarnessProbeSchema>;

/** A bounded delegation request. `workspace` is the isolated directory the
 *  harness may operate in; callers must not pass the same workspace to two
 *  concurrent writers (enforced by the registry's workspace claims). */
export const HarnessRequestSchema = z
  .object({
    prompt: z.string().min(1).max(200_000),
    workspace: z.string().min(1).max(1024),
    model: z.string().min(1).max(200).optional(),
    provider: z.string().min(1).max(64).optional(),
    systemPrompt: z.string().max(50_000).optional(),
    timeoutMs: z.number().int().min(1000).max(3_600_000).default(600_000),
    maxOutputBytes: z.number().int().min(1024).max(50 * 1024 * 1024).default(4 * 1024 * 1024),
    readOnly: z.boolean().default(false),
    metadata: z.record(z.string(), z.string().max(200)).default({}),
  })
  .strict();
export type HarnessRequestData = z.infer<typeof HarnessRequestSchema>;

export interface HarnessRequest extends HarnessRequestData {
  /** Runtime-only cancellation handle; never serialized. */
  readonly signal?: AbortSignal;
}

export const HarnessArtifactSchema = z
  .object({
    path: z.string().min(1).max(1024),
    kind: z.enum(["file", "session", "url", "log"]),
    bytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type HarnessArtifact = z.infer<typeof HarnessArtifactSchema>;

export const HarnessUsageSchema = z
  .object({
    tokensIn: z.number().int().nonnegative().optional(),
    tokensOut: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
  })
  .strict();
export type HarnessUsage = z.infer<typeof HarnessUsageSchema>;

export const HarnessStatusSchema = z.enum(["succeeded", "failed", "timed-out", "cancelled"]);
export type HarnessStatus = z.infer<typeof HarnessStatusSchema>;

export const HarnessResultSchema = z
  .object({
    harnessId: HarnessIdSchema,
    status: HarnessStatusSchema,
    exitCode: z.number().int().nullable(),
    output: z.string(),
    sessionId: z.string().max(200).nullable(),
    artifacts: z.array(HarnessArtifactSchema).max(512),
    usage: HarnessUsageSchema,
    errors: z.array(z.string().max(4000)).max(64),
    /** Tool invocations observed in the harness event stream (evidence of work). */
    toolCalls: z.number().int().nonnegative().default(0),
    durationMs: z.number().nonnegative(),
    /** Redacted argv actually executed (secrets never appear here). */
    command: z.array(z.string().max(4096)).max(64),
  })
  .strict();
export type HarnessResult = z.infer<typeof HarnessResultSchema>;

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly capabilities: HarnessCapabilities;
  /** Cheap availability check: binary/entry existence and version. Never runs a model. */
  probe(): Promise<HarnessProbe>;
  /** Execute one bounded delegation. Must honour timeout, cancellation and output caps. */
  execute(req: HarnessRequest): Promise<HarnessResult>;
}

/** Configuration knobs discovered from the environment. Every field is optional:
 *  an unconfigured harness is reported unavailable, never silently faked. */
export interface HarnessConfig {
  readonly opencodeBin?: string;
  readonly piNodeBin?: string;
  readonly piCliEntry?: string;
  readonly piAgentDir?: string;
  readonly localBaseUrl?: string;
  readonly localModel?: string;
  readonly localApiKeyEnvVar?: string;
}

/** Shared constructor surface for adapters that run a child process. */
export interface ProcessHarnessOptions {
  readonly executable: string;
  readonly baseArgs: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export const DEFAULT_HARNESS_TIMEOUT_MS = 600_000;
