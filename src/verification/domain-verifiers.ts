/**
 * QUACK Phase 3 - Domain Verifiers
 *
 * Provides specialized domain-specific verification rules for coding, research,
 * data pipelines, deployment, and general task objectives.
 */

export interface VerificationEvaluation {
  readonly verified: boolean;
  readonly score: number; // 0.0 to 1.0
  readonly reason: string;
  readonly findings: readonly string[];
  readonly missingCriteria: readonly string[];
}

export interface DomainVerifier {
  readonly name: string;
  verify(context: {
    objective: string;
    finalAnswer?: string;
    diffs?: readonly { path: string; changeType: string }[];
    toolOutputs?: readonly { toolName: string; status: string; data?: unknown; error?: string }[];
  }): Promise<VerificationEvaluation> | VerificationEvaluation;
}

export class CodingVerifier implements DomainVerifier {
  public readonly name = "CodingVerifier";

  public verify(context: {
    objective: string;
    finalAnswer?: string;
    diffs?: readonly { path: string; changeType: string }[];
    toolOutputs?: readonly { toolName: string; status: string; data?: unknown; error?: string }[];
  }): VerificationEvaluation {
    const findings: string[] = [];
    const missing: string[] = [];

    const hasDiffs = (context.diffs && context.diffs.length > 0) || false;
    const hasSuccessfulWrite = (context.toolOutputs || []).some(
      (t) =>
        (t.toolName === "write_file" || t.toolName === "edit_file") &&
        t.status === "SUCCESS"
    );

    const hasErrors = (context.toolOutputs || []).some(
      (t) => t.status === "FAILURE" || t.status === "DENIED"
    );

    if (hasDiffs || hasSuccessfulWrite) {
      findings.push("File modifications were successfully executed");
    } else {
      missing.push("No file changes or file creations observed for coding task");
    }

    if (hasErrors) {
      findings.push("Encountered one or more tool execution failures during execution");
    }

    const verified = (hasDiffs || hasSuccessfulWrite) && !hasErrors;
    const score = verified ? 1.0 : hasDiffs || hasSuccessfulWrite ? 0.7 : 0.2;

    return {
      verified,
      score,
      reason: verified
        ? "Code changes applied and tool actions succeeded without errors"
        : missing.length > 0
        ? missing.join("; ")
        : "Unresolved tool errors during coding execution",
      findings,
      missingCriteria: missing,
    };
  }
}

export class ResearchVerifier implements DomainVerifier {
  public readonly name = "ResearchVerifier";

  public verify(context: {
    objective: string;
    finalAnswer?: string;
    toolOutputs?: readonly { toolName: string; status: string; data?: unknown; error?: string }[];
  }): VerificationEvaluation {
    const findings: string[] = [];
    const missing: string[] = [];

    const hasAnswer = Boolean(context.finalAnswer && context.finalAnswer.trim().length > 30);
    const hasReadTools = (context.toolOutputs || []).some(
      (t) =>
        (t.toolName === "read_file" ||
          t.toolName === "grep_search" ||
          t.toolName === "web_fetch") &&
        t.status === "SUCCESS"
    );

    if (hasReadTools) {
      findings.push("Source information gathered via search/read tools");
    } else {
      missing.push("No research/read tool invocations recorded");
    }

    if (hasAnswer) {
      findings.push("Comprehensive final synthesis provided");
    } else {
      missing.push("Final synthesized answer is absent or too brief");
    }

    const verified = hasAnswer;
    const score = hasAnswer && hasReadTools ? 1.0 : hasAnswer ? 0.75 : 0.3;

    return {
      verified,
      score,
      reason: verified
        ? "Research synthesis provided addressing the objective"
        : missing.join("; "),
      findings,
      missingCriteria: missing,
    };
  }
}

export class GeneralObjectiveVerifier implements DomainVerifier {
  public readonly name = "GeneralObjectiveVerifier";

  public verify(context: {
    objective: string;
    finalAnswer?: string;
    toolOutputs?: readonly { toolName: string; status: string; data?: unknown; error?: string }[];
  }): VerificationEvaluation {
    const findings: string[] = [];
    const missing: string[] = [];

    const hasAnswer = Boolean(context.finalAnswer && context.finalAnswer.trim().length > 0);
    const totalTools = context.toolOutputs?.length || 0;
    const successfulTools = (context.toolOutputs || []).filter((t) => t.status === "SUCCESS").length;

    if (hasAnswer) {
      findings.push("Task concluded with an explicit answer/summary");
    } else {
      missing.push("Task concluded without a final answer");
    }

    if (totalTools > 0) {
      findings.push(`${successfulTools}/${totalTools} tool invocations succeeded`);
    }

    const verified = hasAnswer && (totalTools === 0 || successfulTools > 0);
    const score = verified ? 1.0 : hasAnswer ? 0.6 : 0.0;

    return {
      verified,
      score,
      reason: verified
        ? "Objective marked completed with verified outputs"
        : missing.join("; "),
      findings,
      missingCriteria: missing,
    };
  }
}
