/**
 * QUACK Phase 3 - Agent Verifier Bridge
 *
 * Coordinates domain verifiers to independently judge task completion and quality.
 */

import {
  DomainVerifier,
  CodingVerifier,
  ResearchVerifier,
  GeneralObjectiveVerifier,
  VerificationEvaluation,
} from "./domain-verifiers.js";
import { NormalizedToolResult } from "../agent/types.js";
import { FileDiff } from "../observation/diff-collector.js";

export class AgentVerifierBridge {
  private readonly _verifiers: Map<string, DomainVerifier> = new Map();

  constructor() {
    this.registerVerifier(new CodingVerifier());
    this.registerVerifier(new ResearchVerifier());
    this.registerVerifier(new GeneralObjectiveVerifier());
  }

  public registerVerifier(verifier: DomainVerifier): void {
    this._verifiers.set(verifier.name.toLowerCase(), verifier);
  }

  public async evaluate(params: {
    objective: string;
    domain?: string;
    finalAnswer?: string;
    diffs?: readonly FileDiff[];
    toolResults?: readonly NormalizedToolResult[];
  }): Promise<VerificationEvaluation> {
    const selectedVerifier = this._selectVerifier(params.objective, params.domain);

    const toolOutputs = (params.toolResults || []).map((t) => ({
      toolName: t.toolName,
      status: t.status,
      data: t.data,
      error: t.error,
    }));

    return await selectedVerifier.verify({
      objective: params.objective,
      finalAnswer: params.finalAnswer,
      diffs: params.diffs,
      toolOutputs,
    });
  }

  private _selectVerifier(objective: string, explicitDomain?: string): DomainVerifier {
    if (explicitDomain && this._verifiers.has(explicitDomain.toLowerCase())) {
      return this._verifiers.get(explicitDomain.toLowerCase())!;
    }

    const lower = objective.toLowerCase();
    if (
      lower.includes("code") ||
      lower.includes("fix") ||
      lower.includes("refactor") ||
      lower.includes("build") ||
      lower.includes("implement") ||
      lower.includes("test") ||
      lower.includes("bug")
    ) {
      return this._verifiers.get("codingverifier")!;
    }

    if (
      lower.includes("research") ||
      lower.includes("investigate") ||
      lower.includes("find") ||
      lower.includes("explain") ||
      lower.includes("search")
    ) {
      return this._verifiers.get("researchverifier")!;
    }

    return this._verifiers.get("generalobjectiveverifier")!;
  }
}
