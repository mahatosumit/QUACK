/**
 * QUACK Phase 3 - Failure Classifier
 *
 * Inspects execution errors, tool outcomes, and security denials to classify
 * failure categories deterministically.
 */

import { FailureCategory, FailureAnalysis } from "./types.js";
import { NormalizedToolResult } from "../agent/types.js";

export class FailureClassifier {
  public classify(errorOrResult: unknown): FailureAnalysis {
    let message = "";
    let status: string | undefined;

    if (errorOrResult && typeof errorOrResult === "object") {
      const res = errorOrResult as Partial<NormalizedToolResult>;
      status = res.status;
      message = (res.error || res.rawOutput || "").toLowerCase();
    } else if (errorOrResult instanceof Error) {
      message = errorOrResult.message.toLowerCase();
    } else if (typeof errorOrResult === "string") {
      message = errorOrResult.toLowerCase();
    }

    // 1. Permission / Security / Approval failures
    if (
      status === "APPROVAL_REQUIRED" ||
      status === "DENIED" ||
      message.includes("permission denied") ||
      message.includes("eacces") ||
      message.includes("capability") ||
      message.includes("unauthorized") ||
      message.includes("requires human approval")
    ) {
      return {
        category: "PERMISSION",
        reason: message || "Operation denied by capability broker or requires human approval",
        retryable: false,
        recommendedStrategy:
          status === "APPROVAL_REQUIRED" ? "REQUEST_HUMAN_APPROVAL" : "REPLAN_STEP",
      };
    }

    // 2. Resource / Timeout failures
    if (
      status === "TIMEOUT" ||
      message.includes("timeout") ||
      message.includes("timed out") ||
      message.includes("etimedout") ||
      message.includes("rate limit") ||
      message.includes("429") ||
      message.includes("out of memory") ||
      message.includes("enospc")
    ) {
      return {
        category: "RESOURCE",
        reason: message || "Resource constraint or timeout exceeded",
        retryable: true,
        recommendedStrategy: "RETRY_WITH_BACKOFF",
        backoffMs: 1000,
      };
    }

    // 3. Validation / Argument errors
    if (
      message.includes("invalid argument") ||
      message.includes("missing parameter") ||
      message.includes("schema") ||
      message.includes("enoent") ||
      message.includes("no such file") ||
      message.includes("syntaxerror")
    ) {
      return {
        category: "VALIDATION",
        reason: message || "Parameter validation or path resolution error",
        retryable: true,
        recommendedStrategy: "ADAPT_ARGUMENTS",
      };
    }

    // 4. Model / Gateway errors
    if (
      message.includes("model unavailable") ||
      message.includes("context length exceeded") ||
      message.includes("token limit") ||
      message.includes("bad gateway") ||
      message.includes("502") ||
      message.includes("503")
    ) {
      return {
        category: "MODEL",
        reason: message || "Model gateway failure or context limit exceeded",
        retryable: true,
        recommendedStrategy: message.includes("context") ? "PRUNE_CONTEXT" : "RETRY_WITH_BACKOFF",
        backoffMs: 2000,
      };
    }

    // 5. Transient network/process errors
    if (
      message.includes("econnreset") ||
      message.includes("socket hang up") ||
      message.includes("network error") ||
      message.includes("temporarily unavailable")
    ) {
      return {
        category: "TRANSIENT",
        reason: message || "Transient execution error",
        retryable: true,
        recommendedStrategy: "RETRY_WITH_BACKOFF",
        backoffMs: 500,
      };
    }

    // 6. Permanent / Unrecoverable errors
    return {
      category: "PERMANENT",
      reason: message || "Unrecoverable permanent execution failure",
      retryable: false,
      recommendedStrategy: "REPLAN_STEP",
    };
  }
}
