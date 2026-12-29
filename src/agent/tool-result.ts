/**
 * QUACK Phase 3 - Normalized Tool Result System
 *
 * Provides standard outcome normalization for all tool executions and capability broker decisions.
 * Enforces uniform statuses: SUCCESS, FAILURE, DENIED, APPROVAL_REQUIRED, TIMEOUT, CANCELLED, PARTIAL, UNAVAILABLE.
 */

import {
  ToolIntent,
  NormalizedToolResult,
  ToolResultStatus,
} from "./types.js";
import { CapabilityDecision } from "../security/capability-broker.js";

export class ToolResultNormalizer {
  public static normalizeSuccess(
    intent: ToolIntent,
    data: unknown,
    executionTimeMs: number,
    metadata?: Record<string, unknown>
  ): NormalizedToolResult {
    const rawOutput = typeof data === "string" ? data : JSON.stringify(data);
    return {
      intentId: intent.intentId,
      toolName: intent.toolName,
      status: "SUCCESS",
      data,
      rawOutput,
      executionTimeMs,
      metadata,
    };
  }

  public static normalizeFailure(
    intent: ToolIntent,
    error: unknown,
    executionTimeMs: number,
    metadata?: Record<string, unknown>
  ): NormalizedToolResult {
    const errorMessage =
      error instanceof Error
        ? error.message
        : typeof error === "string"
        ? error
        : JSON.stringify(error);

    return {
      intentId: intent.intentId,
      toolName: intent.toolName,
      status: "FAILURE",
      error: errorMessage,
      rawOutput: errorMessage,
      executionTimeMs,
      metadata,
    };
  }

  public static normalizeBrokerDecision(
    intent: ToolIntent,
    decision: CapabilityDecision,
    executionTimeMs: number = 0
  ): NormalizedToolResult {
    let status: ToolResultStatus;
    let error: string | undefined;

    switch (decision.outcome) {
      case "ALLOW":
        status = "SUCCESS";
        break;
      case "REQUIRE_APPROVAL":
        status = "APPROVAL_REQUIRED";
        error = `Operation requires human approval: ${decision.reason}`;
        break;
      case "DENY":
        status = "DENIED";
        error = `Operation denied by security policy: ${decision.reason}`;
        break;
      case "TIMEOUT":
        status = "TIMEOUT";
        error = `Capability grant expired or timed out: ${decision.reason}`;
        break;
      case "CONSTRAIN":
        status = "PARTIAL";
        error = `Operation constrained by policy: ${decision.reason}`;
        break;
      default:
        status = "FAILURE";
        error = `Unknown capability outcome: ${decision.reason}`;
        break;
    }

    return {
      intentId: intent.intentId,
      toolName: intent.toolName,
      status,
      error,
      executionTimeMs,
      capabilityDecision: decision,
      metadata: {
        policyRef: decision.policyRef,
        grantId: decision.grantId,
        constraints: decision.constraints,
      },
    };
  }

  public static normalizeTimeout(
    intent: ToolIntent,
    timeoutMs: number
  ): NormalizedToolResult {
    return {
      intentId: intent.intentId,
      toolName: intent.toolName,
      status: "TIMEOUT",
      error: `Execution timed out after ${timeoutMs}ms`,
      executionTimeMs: timeoutMs,
    };
  }

  public static normalizeCancelled(
    intent: ToolIntent,
    reason?: string
  ): NormalizedToolResult {
    return {
      intentId: intent.intentId,
      toolName: intent.toolName,
      status: "CANCELLED",
      error: reason || "Execution was cancelled",
      executionTimeMs: 0,
    };
  }

  public static normalizeUnavailable(
    intent: ToolIntent,
    reason?: string
  ): NormalizedToolResult {
    return {
      intentId: intent.intentId,
      toolName: intent.toolName,
      status: "UNAVAILABLE",
      error: reason || `Tool '${intent.toolName}' is unavailable or not registered`,
      executionTimeMs: 0,
    };
  }
}
