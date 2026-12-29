/***
 * Mission 07 — Typed Acceptance Criteria Verification
 *
 * Replaces keyword-based acceptance criteria evaluation with typed,
 * evidence-based verification. Each criterion has a concrete verification
 * mechanism that inspects actual runtime state (filesystem, command output,
 * test results) rather than trusting model assertions or generic keyword
 * matching.
 *
 * Unsupported criteria fail closed (status UNSUPPORTED). Verification
 * failures result in FAILED status. A mission cannot reach
 * STOP_GOAL_ACHIEVED unless every mandatory criterion is PASSED.
 */

import { readFile, access, constants as fsConstants } from "node:fs/promises";
import { type JsonObject } from "../../core/types.js";

/*** Criterion types ***/

export type CriterionType =
  | "file_exists"
  | "file_not_exists"
  | "file_contains"
  | "file_not_contains"
  | "file_exact_content"
  | "directory_exists"
  | "command_exit_code"
  | "test_passed";

export type CriterionStatus = "PASSED" | "FAILED" | "UNRESOLVED" | "UNSUPPORTED";

export interface AcceptanceCriterion {
  /** Stable identifier for the criterion. */
  readonly id: string;
  /** Typed verification mechanism. */
  readonly type: CriterionType;
  /** Target resource (file path, command, etc.). */
  readonly target: string;
  /** Expected value (content, exit code, etc.). */
  readonly expected?: string;
  /** Verification mechanism description. */
  readonly mechanism?: string;
  /** Result status. */
  readonly status: CriterionStatus;
  /** Actual observation from verification. */
  readonly actual?: string;
  /** Evidence reference. */
  readonly evidenceRef?: string;
  /** Timestamp of verification. */
  readonly verifiedAt?: string;
  /** Failure reason when unmet. */
  readonly failureReason?: string;
}

/** Result of evaluating a single criterion. */
export interface CriterionResult {
  readonly id: string;
  readonly type: CriterionType;
  readonly target: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly status: CriterionStatus;
  readonly mechanism: string;
  readonly evidenceRef: string;
  readonly verifiedAt: string;
  readonly failureReason?: string;
}

/** All criteria results together. */
export interface CriteriaEvaluation {
  readonly criteria: readonly CriterionResult[];
  readonly allPassed: boolean;
  readonly anyFailed: boolean;
  readonly anyUnresolved: boolean;
  readonly anyUnsupported: boolean;
}

/*** Verifier ***/

/**
 * Evaluates acceptance criteria against actual runtime state.
 * Each criterion type has a dedicated verification method that inspects
 * real filesystem state, command output, or test results — never model
 * assertions.
 */
export class AcceptanceCriteriaVerifier {
  private readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  /**
   * Evaluate all criteria. Returns the full evaluation result.
   * A mission must not complete unless allPassed is true and anyFailed,
   * anyUnresolved, and anyUnsupported are all false.
   */
  async evaluate(criteria: readonly AcceptanceCriterion[]): Promise<CriteriaEvaluation> {
    const results: CriterionResult[] = [];

    for (const criterion of criteria) {
      const result = await this.evaluateOne(criterion);
      results.push(result);
    }

    const allPassed = results.every((r) => r.status === "PASSED");
    const anyFailed = results.some((r) => r.status === "FAILED");
    const anyUnresolved = results.some((r) => r.status === "UNRESOLVED");
    const anyUnsupported = results.some((r) => r.status === "UNSUPPORTED");

    return { criteria: results, allPassed, anyFailed, anyUnresolved, anyUnsupported };
  }

  private async evaluateOne(criterion: AcceptanceCriterion): Promise<CriterionResult> {
    const now = new Date().toISOString();

    try {
      switch (criterion.type) {
        case "file_exists":
          return await this.verifyFileExists(criterion, now);
        case "file_not_exists":
          return await this.verifyFileNotExists(criterion, now);
        case "file_contains":
          return await this.verifyFileContains(criterion, now);
        case "file_not_contains":
          return await this.verifyFileNotContains(criterion, now);
        case "file_exact_content":
          return await this.verifyFileExactContent(criterion, now);
        case "directory_exists":
          return await this.verifyDirectoryExists(criterion, now);
        case "command_exit_code":
          return await this.verifyCommandExitCode(criterion, now);
        case "test_passed":
          return await this.verifyTestPassed(criterion, now);
        default:
          return this.unsupported(criterion, `Unknown criterion type: ${criterion.type}`, now);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected: criterion.expected,
        actual: undefined,
        status: "UNRESOLVED",
        mechanism: "verification error",
        evidenceRef: criterion.target,
        verifiedAt: now,
        failureReason: `Verification tool failure: ${message}`,
      };
    }
  }

  // ---- file_exists ----

  private async verifyFileExists(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    try {
      await access(this.resolvePath(criterion.target), fsConstants.F_OK);
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected: "exists",
        actual: "exists",
        status: "PASSED",
        mechanism: "fs.access(F_OK)",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
      };
    } catch {
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected: "exists",
        actual: "not found",
        status: "FAILED",
        mechanism: "fs.access(F_OK)",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: `File does not exist: ${criterion.target}`,
      };
    }
  }

  // ---- file_not_exists ----

  private async verifyFileNotExists(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    try {
      await access(this.resolvePath(criterion.target), fsConstants.F_OK);
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected: "not exists",
        actual: "exists",
        status: "FAILED",
        mechanism: "fs.access(F_OK)",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: `File exists but criterion requires absence: ${criterion.target}`,
      };
    } catch {
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected: "not exists",
        actual: "not found",
        status: "PASSED",
        mechanism: "fs.access(F_OK)",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
      };
    }
  }

  // ---- file_contains ----

  private async verifyFileContains(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    const expected = criterion.expected ?? "";
    try {
      const content = await readFile(this.resolvePath(criterion.target), "utf8");
      const found = content.includes(expected);
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected,
        actual: found ? "contains expected text" : "does not contain expected text",
        status: found ? "PASSED" : "FAILED",
        mechanism: "fs.readFile + String.includes",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: found
          ? undefined
          : `File does not contain expected text: ${expected}`,
      };
    } catch {
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected,
        actual: "unreadable",
        status: "UNRESOLVED",
        mechanism: "fs.readFile + String.includes",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: `Cannot read file: ${criterion.target}`,
      };
    }
  }

  // ---- file_not_contains ----

  private async verifyFileNotContains(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    const expected = criterion.expected ?? "";
    try {
      const content = await readFile(this.resolvePath(criterion.target), "utf8");
      const notFound = !content.includes(expected);
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected,
        actual: notFound ? "does not contain expected text" : "contains expected text",
        status: notFound ? "PASSED" : "FAILED",
        mechanism: "fs.readFile + !String.includes",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: notFound
          ? undefined
          : `File contains text that should be absent: ${expected}`,
      };
    } catch {
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected,
        actual: "unreadable",
        status: "UNRESOLVED",
        mechanism: "fs.readFile + !String.includes",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: `Cannot read file: ${criterion.target}`,
      };
    }
  }

  // ---- file_exact_content ----

  private async verifyFileExactContent(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    const expected = criterion.expected ?? "";
    try {
      const content = await readFile(this.resolvePath(criterion.target), "utf8");
      const exact = content === expected;
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected,
        actual: exact ? "exact match" : "content differs",
        status: exact ? "PASSED" : "FAILED",
        mechanism: "fs.readFile + String equality",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: exact
          ? undefined
          : `File content does not exactly match expected value`,
      };
    } catch {
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected,
        actual: "unreadable",
        status: "UNRESOLVED",
        mechanism: "fs.readFile + String equality",
        evidenceRef: `file:${criterion.target}`,
        verifiedAt: now,
        failureReason: `Cannot read file: ${criterion.target}`,
      };
    }
  }

  // ---- directory_exists ----

  private async verifyDirectoryExists(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    try {
      const stat = await access(this.resolvePath(criterion.target), fsConstants.F_OK)
        .then(() => undefined)
        .catch(() => undefined);
      // access only tells us F_OK passed; need stat to confirm directory
      const { stat: statFn } = await import("node:fs/promises");
      const stats = await statFn(this.resolvePath(criterion.target));
      const isDir = stats.isDirectory();
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected: "is directory",
        actual: isDir ? "is directory" : "not a directory",
        status: isDir ? "PASSED" : "FAILED",
        mechanism: "fs.stat + isDirectory()",
        evidenceRef: `directory:${criterion.target}`,
        verifiedAt: now,
        failureReason: isDir ? undefined : `Path is not a directory: ${criterion.target}`,
      };
    } catch {
      return {
        id: criterion.id,
        type: criterion.type,
        target: criterion.target,
        expected: "is directory",
        actual: "not found",
        status: "FAILED",
        mechanism: "fs.stat + isDirectory()",
        evidenceRef: `directory:${criterion.target}`,
        verifiedAt: now,
        failureReason: `Directory does not exist: ${criterion.target}`,
      };
    }
  }

  // ---- command_exit_code ----

  private async verifyCommandExitCode(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    const expected = criterion.expected ?? "0";
    const expectedCode = Number.parseInt(expected, 10);
    if (Number.isNaN(expectedCode)) {
      return this.unsupported(
        criterion,
        `command_exit_code requires a numeric expected value, got: ${expected}`,
        now,
      );
    }
    // Command execution is delegated to the governed tool executor.
    // We cannot run arbitrary commands here without bypassing the authority gate.
    // Instead, we record that this criterion requires tool-based verification
    // and mark it UNRESOLVED until the governed loop supplies actual tool output.
    return {
      id: criterion.id,
      type: criterion.type,
      target: criterion.target,
      expected,
      actual: "requires tool execution",
      status: "UNRESOLVED",
      mechanism: "terminal.execute + exit code comparison",
      evidenceRef: `command:${criterion.target}`,
      verifiedAt: now,
      failureReason: `Command exit code verification requires governed tool execution; criterion cannot be verified statically`,
    };
  }

  // ---- test_passed ----

  private async verifyTestPassed(
    criterion: AcceptanceCriterion,
    now: string,
  ): Promise<CriterionResult> {
    // Same as command_exit_code — test execution requires governed tool
    // execution. Mark UNRESOLVED until the loop supplies actual tool output.
    return {
      id: criterion.id,
      type: criterion.type,
      target: criterion.target,
      expected: criterion.expected ?? "0",
      actual: "requires tool execution",
      status: "UNRESOLVED",
      mechanism: "terminal.execute + exit code == 0",
      evidenceRef: `command:${criterion.target}`,
      verifiedAt: now,
      failureReason: `Test verification requires governed tool execution; criterion cannot be verified statically`,
    };
  }

  // ---- unsupported ----

  private unsupported(
    criterion: AcceptanceCriterion,
    reason: string,
    now: string,
  ): CriterionResult {
    return {
      id: criterion.id,
      type: criterion.type,
      target: criterion.target,
      expected: criterion.expected,
      actual: undefined,
      status: "UNSUPPORTED",
      mechanism: "none",
      evidenceRef: criterion.target,
      verifiedAt: now,
      failureReason: reason,
    };
  }

  private resolvePath(target: string): string {
    const { resolve, relative, isAbsolute } = require("node:path");
    const root = resolve(this.workspaceRoot);
    const targetPath = isAbsolute(target) ? target : resolve(root, target);
    const rel = relative(root, targetPath);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return targetPath;
    }
    throw new Error(`Path ${target} is outside workspace root`);
  }
}

/** Create a criterion from a legacy string criterion (backward compatibility).
 * String criteria like "file contains X" are parsed into typed criteria
 * where possible; unsupported formats result in UNSUPPORTED status.
 */
export function parseLegacyCriterion(
  id: string,
  criterionText: string,
): AcceptanceCriterion {
  const text = criterionText.trim();
  const lower = text.toLowerCase();

  // Match "file X contains Y" or "file X not contains Y"
  const fileContainsMatch = lower.match(/^(.+?)\s+(not\s+)?contains\s+(.+)$/);
  if (fileContainsMatch) {
    const [, target, not, expected] = fileContainsMatch;
    return {
      id,
      type: not ? "file_not_contains" : "file_contains",
      target: target.trim(),
      expected: expected.trim(),
      status: "UNRESOLVED",
    };
  }

  // Match "file X exists" or "file X does not exist"
  const fileExistsMatch = lower.match(/^(.+?)\s+(does\s+not\s+)?exist(s)?$/);
  if (fileExistsMatch) {
    const [, target, not] = fileExistsMatch;
    return {
      id,
      type: not ? "file_not_exists" : "file_exists",
      target: target.trim(),
      status: "UNRESOLVED",
    };
  }

  // Match "directory X exists"
  const dirExistsMatch = lower.match(/^directory\s+(.+?)\s+exist(s)?$/);
  if (dirExistsMatch) {
    return {
      id,
      type: "directory_exists",
      target: dirExistsMatch[1].trim(),
      status: "UNRESOLVED",
    };
  }

  // Unsupported — fail closed
  return {
    id,
    type: "file_contains", // fallback type, will be marked UNSUPPORTED
    target: text,
    status: "UNSUPPORTED",
  };
}
