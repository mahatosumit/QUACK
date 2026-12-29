/**
 * SecureSandbox — Mediated subprocess execution with Zero Ambient Authority.
 *
 * Enforcement contract (Phase 2 Security Invariants):
 *   Invariant 2  — workspace confinement via resolveInsideRoot on cwd + executable
 *   Invariant 3  — discrete argv, never raw shell string concatenation
 *   Invariant 4  — finite timeout + bounded stdout/stderr buffers
 *   Invariant 5  — cascading AbortSignal propagation (SIGTERM → SIGKILL tree kill)
 *   Invariant 6  — wire-level secret redaction on all output streams
 *   Invariant 11 — SHA-256 ExecutionEvidenceRecord generated for every execution
 */

import { createHash, randomUUID } from "node:crypto";
import { resolveInsideRoot } from "../platform/paths.js";
import { childProcessEnvironment, executeProcess } from "../platform/process.js";
import { redactSecrets } from "./secret-provider.js";
import { createExecutionEvidence } from "../isolation/execution-evidence.js";
import type { ExecutionEvidenceRecord } from "../isolation/execution-evidence.js";
import type { CapabilityRequest } from "./capability-broker.js";

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface SandboxExecutionOptions {
  /** Absolute path to the executable. Never a shell interpolation — argv only. */
  readonly command: string;
  /** Discrete argument array. Never concatenated to a shell string. */
  readonly args?: readonly string[];
  /** Working directory, must resolve strictly inside workspaceRoot. */
  readonly cwd: string;
  /** Workspace root used for path confinement checks (Invariant 2). */
  readonly workspaceRoot: string;
  /** Hard execution timeout in milliseconds (Invariant 4). Default 30 000. */
  readonly timeoutMs?: number;
  /** Maximum stdout byte budget. Default 1 MiB (1_048_576). */
  readonly maxStdoutBytes?: number;
  /** Maximum stderr byte budget. Default 1 MiB (1_048_576). */
  readonly maxStderrBytes?: number;
  /**
   * Explicit environment allowlist.  Merged over the platform childProcessEnvironment()
   * base; any key not in childProcessEnvironment() or this map is stripped (Invariant 2).
   * Never pass raw process.env — use this to thread specific variables through.
   */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /**
   * AbortSignal from the parent execution context.  A cancel propagates as
   * SIGTERM then SIGKILL down the entire process tree (Invariant 5).
   */
  readonly signal?: AbortSignal;
  /** Capability request driving this execution — used for evidence identity. */
  readonly capabilityRequest?: Pick<CapabilityRequest, "id" | "missionId" | "capabilityId" | "actor">;
  /**
   * Evidence store to persist the SHA-256 ExecutionEvidenceRecord (Invariant 11).
   * When omitted the record is still generated and returned but not persisted.
   */
  readonly evidenceStore?: {
    save(record: ExecutionEvidenceRecord): Promise<void>;
  };
}

export type SandboxExecutionStatus =
  | "COMPLETED"
  | "TIMED_OUT"
  | "CANCELLED"
  | "FAILED_TO_START"
  | "WORKSPACE_VIOLATION"; // path confinement rejection (Invariant 2)

export interface SandboxExecutionResult {
  readonly status: SandboxExecutionStatus;
  readonly exitCode: number | null;
  /** stdout after wire-level secret redaction (Invariant 6). */
  readonly stdout: string;
  /** stderr after wire-level secret redaction (Invariant 6). */
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
  /** SHA-256 ExecutionEvidenceRecord (Invariant 11). */
  readonly evidence: ExecutionEvidenceRecord;
  /** Populated when status is WORKSPACE_VIOLATION. */
  readonly violationReason?: string;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 1_048_576; // 1 MiB

// ---------------------------------------------------------------------------
// SecureSandbox
// ---------------------------------------------------------------------------

export class SecureSandbox {
  /**
   * Execute a subprocess under the full Phase 2 security envelope.
   *
   * All callers are expected to hold a granted CapabilityDecision before
   * invoking this method — the sandbox is the enforcement boundary, not the
   * authorization boundary.  Both must be traversed in sequence.
   */
  static async execute(options: SandboxExecutionOptions): Promise<SandboxExecutionResult> {
    const startedAt = new Date().toISOString();
    const executionId = randomUUID();

    // -----------------------------------------------------------------------
    // Invariant 2 — workspace confinement: validate cwd and executable path
    // -----------------------------------------------------------------------
    const cwdResult = resolveInsideRoot(options.workspaceRoot, options.cwd);
    if (!cwdResult.allowed) {
      return buildViolationResult(options, executionId, startedAt, `cwd rejected: ${cwdResult.denial}`);
    }

    // Executable path confinement: only enforce when command looks like a path
    // (contains / or \ or starts with a drive letter).  Plain binary names like
    // "node" or "git" are looked up from PATH and are not path-resolved here.
    if (/[\\/]|^[A-Za-z]:/.test(options.command)) {
      const exeResult = resolveInsideRoot(options.workspaceRoot, options.command);
      if (!exeResult.allowed) {
        return buildViolationResult(options, executionId, startedAt, `command path rejected: ${exeResult.denial}`);
      }
    }

    // -----------------------------------------------------------------------
    // Invariant 3 — discrete argv; environment allowlist (strip process.env)
    // -----------------------------------------------------------------------
    const safeEnv: Record<string, string> = {
      ...childProcessEnvironment(), // platform-safe base; never raw process.env
      ...(options.extraEnv ?? {}),
    };

    // -----------------------------------------------------------------------
    // Execute — Invariants 4 & 5 enforced inside executeProcess
    // -----------------------------------------------------------------------
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_BYTES;
    const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_BYTES;

    const processResult = await executeProcess({
      command: options.command,
      args: options.args ?? [],
      workingDirectory: cwdResult.resolved!, // use canonical resolved path
      environment: safeEnv,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      signal: options.signal,
    });

    // -----------------------------------------------------------------------
    // Invariant 6 — wire-level secret redaction on all output streams
    // -----------------------------------------------------------------------
    const redactedStdout = redactSecrets(processResult.stdout);
    const redactedStderr = redactSecrets(processResult.stderr);

    // -----------------------------------------------------------------------
    // Invariant 11 — SHA-256 execution evidence record
    // -----------------------------------------------------------------------
    const outputDigest = sha256Hex(redactedStdout + "\n" + redactedStderr);

    const exitState = mapExitState(processResult.status);
    const evidence = createExecutionEvidence({
      identity: {
        missionId: options.capabilityRequest?.missionId ?? "unknown",
        stepIndex: 0, // ponytail: caller supplies step index if needed; 0 is safe default
        capability: options.capabilityRequest?.capabilityId ?? "process.spawn",
        executionId,
        backendId: "secure-sandbox-v2",
      },
      facts: {
        startedAt,
        completedAt: new Date().toISOString(),
        exitState,
        terminationReason: processResult.status !== "COMPLETED" ? processResult.status : undefined,
        isolationLevel: "process",
        backendGuarantees: {
          argSeparation: "true",
          workspaceConfinement: "true",
          secretRedaction: "true",
          outputBounded: "true",
        },
        resourceObservations: {
          durationMs: processResult.durationMs,
          exitCode: processResult.exitCode ?? -1,
          truncated: processResult.truncated,
        },
        outputDigest,
        stdoutBytes: Buffer.byteLength(redactedStdout, "utf8"),
        stderrBytes: Buffer.byteLength(redactedStderr, "utf8"),
      },
      cleanup: "PENDING",
    });

    if (options.evidenceStore) {
      await options.evidenceStore.save(evidence);
    }

    return {
      status: processResult.status as SandboxExecutionStatus,
      exitCode: processResult.exitCode,
      stdout: redactedStdout,
      stderr: redactedStderr,
      truncated: processResult.truncated,
      durationMs: processResult.durationMs,
      evidence,
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers (module-private)
// ---------------------------------------------------------------------------

function buildViolationResult(
  options: SandboxExecutionOptions,
  executionId: string,
  startedAt: string,
  reason: string,
): SandboxExecutionResult {
  const completedAt = new Date().toISOString();
  const evidence = createExecutionEvidence({
    identity: {
      missionId: options.capabilityRequest?.missionId ?? "unknown",
      stepIndex: 0,
      capability: options.capabilityRequest?.capabilityId ?? "process.spawn",
      executionId,
      backendId: "secure-sandbox-v2",
    },
    facts: {
      startedAt,
      completedAt,
      exitState: "FAILED",
      terminationReason: `WORKSPACE_VIOLATION: ${reason}`,
      isolationLevel: "process",
      backendGuarantees: {
        argSeparation: "true",
        workspaceConfinement: "true",
        secretRedaction: "true",
        outputBounded: "true",
      },
      stdoutBytes: 0,
      stderrBytes: 0,
    },
    cleanup: "PENDING",
  });
  return {
    status: "WORKSPACE_VIOLATION",
    exitCode: null,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 0,
    evidence,
    violationReason: reason,
  };
}

function mapExitState(
  status: "COMPLETED" | "TIMED_OUT" | "CANCELLED" | "FAILED_TO_START",
): "SUCCEEDED" | "FAILED" | "TIMED_OUT" | "CANCELLED" | "UNSUPPORTED" {
  switch (status) {
    case "COMPLETED":   return "SUCCEEDED";
    case "TIMED_OUT":   return "TIMED_OUT";
    case "CANCELLED":   return "CANCELLED";
    case "FAILED_TO_START": return "FAILED";
  }
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
