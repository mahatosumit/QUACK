import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanyBrainService, type EmbeddingProvider } from "./service.js";
import {
  DATASET_BASELINE, DATASET_DOCUMENTS, DATASET_QUERIES, DATASET_VERSION,
  type EvalQuery,
} from "./evals/dataset.v1.js";
import { splitSentences } from "./text.js";

export interface QueryEvaluationResult {
  readonly id: string;
  readonly query: string;
  readonly abstained: boolean;
  readonly answer: string;
  readonly precisionAt3: number;
  readonly recallAt3: number;
  readonly reciprocalRank: number;
  readonly citationCorrectness: number;
  readonly groundedness: number;
  readonly unsupportedClaimRate: number;
  readonly permissionIsolated: boolean;
  readonly conflictDetected: boolean;
  readonly citations: readonly { sourceUri: string; version: number; quote: string; quoteVerified: boolean }[];
  readonly topSources: readonly string[];
  readonly forbiddenSourceLeaked: boolean;
}

export interface CompanyBrainEvaluationResult {
  readonly datasetVersion: string;
  readonly generatedAt: string;
  readonly metrics: {
    readonly precisionAt3: number;
    readonly recallAt3: number;
    readonly mrr: number;
    readonly citationCorrectness: number;
    readonly groundedness: number;
    readonly unsupportedClaimRate: number;
    readonly abstentionQuality: number;
    readonly answerCoverage: number;
    readonly permissionIsolation: number;
  };
  readonly baseline: typeof DATASET_BASELINE;
  readonly passed: boolean;
  readonly failures: readonly string[];
  readonly cases: readonly QueryEvaluationResult[];
}

async function evaluateQuery(service: CompanyBrainService, q: EvalQuery): Promise<QueryEvaluationResult> {
  const result = await service.answer({ query: q.query, principal: q.principal, limit: 5, mode: "hybrid" });
  const topHits = result.hits.slice(0, 3);
  const topSources = [...new Set(topHits.map((h) => h.sourceUri))];
  const relevant = new Set(q.relevantSourceUris);
  const relevantRetrieved = topSources.filter((s) => relevant.has(s));
  const precisionAt3 = topSources.length === 0 ? (q.unanswerable ? 1 : 0) : relevantRetrieved.length / topSources.length;
  const recallAt3 = relevant.size === 0 ? 1 : relevantRetrieved.length / relevant.size;
  const firstRelevantRank = result.hits.findIndex((h) => relevant.has(h.sourceUri));
  const reciprocalRank = q.unanswerable ? 1 : firstRelevantRank >= 0 ? 1 / (firstRelevantRank + 1) : 0;

  // Verify each citation quote exists verbatim in the cited source chunk.
  const citationChecks: Array<{ sourceUri: string; version: number; quote: string; quoteVerified: boolean }> = [];
  let verifiedCitations = 0;
  for (const citation of result.citations) {
    const doc = service.getDocument(citation.documentId, q.principal, citation.version);
    const chunk = doc?.chunks.find((c) => c.id === citation.chunkId);
    const normalize = (t: string) => t.replace(/\s+/g, " ").trim();
    const quoteVerified = chunk !== undefined && (chunk.text.includes(citation.quote) || normalize(chunk.text).includes(normalize(citation.quote)));
    if (quoteVerified && relevant.has(citation.sourceUri)) verifiedCitations++;
    citationChecks.push({ sourceUri: citation.sourceUri, version: citation.version, quote: citation.quote, quoteVerified });
  }
  const citationCorrectness = result.abstained
    ? (q.unanswerable ? 1 : 0)
    : result.citations.length === 0 ? 0 : verifiedCitations / result.citations.length;

  // Groundedness: every factual sentence in the cited answer must carry a
  // citation marker from the returned citations; the conflict disclaimer prefix
  // is metadata, not a factual claim.
  const factualPart = result.answer.includes("\n") && result.answer.startsWith("Sources conflict") ? result.answer.slice(result.answer.indexOf("\n") + 1) : result.answer;
  const sentences = result.abstained ? [] : splitSentences(factualPart);
  const cited = sentences.filter((s) => /\[\d+\]/.test(s)).length;
  const groundedness = result.abstained ? 1 : sentences.length === 0 ? 0 : cited / sentences.length;
  const unsupportedClaimRate = result.abstained ? 0 : 1 - groundedness;

  const forbidden = new Set(q.forbiddenSourceUris ?? []);
  const forbiddenSourceLeaked = result.hits.some((h) => forbidden.has(h.sourceUri)) || result.citations.some((c) => forbidden.has(c.sourceUri));
  const permissionIsolated = !forbiddenSourceLeaked;
  const conflictDetected = result.conflicts.length > 0;
  return {
    id: q.id, query: q.query, abstained: result.abstained, answer: result.answer,
    precisionAt3, recallAt3, reciprocalRank, citationCorrectness, groundedness, unsupportedClaimRate,
    permissionIsolated, conflictDetected, citations: citationChecks, topSources, forbiddenSourceLeaked,
  };
}

/** Run the versioned evaluation on a fresh isolated store so it never mutates
 *  operator knowledge data. Deterministic with the local embedding baseline. */
export async function runCompanyBrainEvaluation(options: { embeddingProvider?: EmbeddingProvider } = {}): Promise<CompanyBrainEvaluationResult> {
  const dir = mkdtempSync(join(tmpdir(), "company-brain-eval-"));
  try {
    const service = new CompanyBrainService({ dataDir: dir, ...(options.embeddingProvider ? { embeddingProvider: options.embeddingProvider } : {}) });
    service.load();
    const admin = { id: "eval-admin", scopes: ["*"] };
    for (const doc of DATASET_DOCUMENTS) {
      await service.ingest({
        title: doc.title, sourceUri: doc.sourceUri, sourceType: doc.sourceType, mimeType: doc.mimeType,
        owner: doc.owner, scope: doc.scope,
        ...(doc.accessTags ? { accessTags: doc.accessTags } : {}),
        content: doc.content,
      });
    }
    const cases: QueryEvaluationResult[] = [];
    for (const q of DATASET_QUERIES) cases.push(await evaluateQuery(service, q));
    const answerable = DATASET_QUERIES.filter((q) => !q.unanswerable);
    const unanswerable = DATASET_QUERIES.filter((q) => q.unanswerable);
    const metricCases = cases.filter((c) => {
      const q = DATASET_QUERIES.find((x) => x.id === c.id)!;
      return q.relevantSourceUris.length > 0;
    });
    const mean = (values: number[]): number => values.length === 0 ? 1 : Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(4));
    const abstentionQuality = mean(unanswerable.map((q) => {
      const c = cases.find((x) => x.id === q.id)!;
      return c.abstained ? 1 : 0;
    }));
    const answerCoverage = mean(answerable.map((q) => {
      const c = cases.find((x) => x.id === q.id)!;
      const containsOk = !q.expectedAnswerContains || q.expectedAnswerContains.every((text) => c.answer.toLowerCase().includes(text.toLowerCase()));
      const versionOk = !q.expectedVersionBySourceUri || Object.entries(q.expectedVersionBySourceUri).every(([uri, version]) => c.citations.some((ci) => ci.sourceUri === uri && ci.version === version));
      const conflictOk = q.expectConflict === undefined || (q.expectConflict ? c.conflictDetected : !c.conflictDetected);
      return !c.abstained && containsOk && versionOk && conflictOk ? 1 : 0;
    }));
    const metrics = {
      precisionAt3: mean(metricCases.map((c) => c.precisionAt3)),
      recallAt3: mean(metricCases.map((c) => c.recallAt3)),
      mrr: mean(metricCases.map((c) => c.reciprocalRank)),
      citationCorrectness: mean(cases.map((c) => c.citationCorrectness)),
      groundedness: mean(cases.map((c) => c.groundedness)),
      unsupportedClaimRate: mean(cases.map((c) => c.unsupportedClaimRate)),
      abstentionQuality,
      answerCoverage,
      permissionIsolation: mean(cases.map((c) => c.permissionIsolated ? 1 : 0)),
    };
    const failures: string[] = [];
    if (metrics.precisionAt3 < DATASET_BASELINE.precisionAt3) failures.push(`precisionAt3 ${metrics.precisionAt3} < ${DATASET_BASELINE.precisionAt3}`);
    if (metrics.recallAt3 < DATASET_BASELINE.recallAt3) failures.push(`recallAt3 ${metrics.recallAt3} < ${DATASET_BASELINE.recallAt3}`);
    if (metrics.mrr < DATASET_BASELINE.mrr) failures.push(`mrr ${metrics.mrr} < ${DATASET_BASELINE.mrr}`);
    if (metrics.citationCorrectness < DATASET_BASELINE.citationCorrectness) failures.push(`citationCorrectness ${metrics.citationCorrectness} < ${DATASET_BASELINE.citationCorrectness}`);
    if (metrics.groundedness < DATASET_BASELINE.groundedness) failures.push(`groundedness ${metrics.groundedness} < ${DATASET_BASELINE.groundedness}`);
    if (metrics.unsupportedClaimRate > DATASET_BASELINE.unsupportedClaimRateMax) failures.push(`unsupportedClaimRate ${metrics.unsupportedClaimRate} > ${DATASET_BASELINE.unsupportedClaimRateMax}`);
    if (metrics.abstentionQuality < DATASET_BASELINE.abstentionQuality) failures.push(`abstentionQuality ${metrics.abstentionQuality} < ${DATASET_BASELINE.abstentionQuality}`);
    if (metrics.answerCoverage < DATASET_BASELINE.answerCoverage) failures.push(`answerCoverage ${metrics.answerCoverage} < ${DATASET_BASELINE.answerCoverage}`);
    if (metrics.permissionIsolation < DATASET_BASELINE.permissionIsolation) failures.push(`permissionIsolation ${metrics.permissionIsolation} < ${DATASET_BASELINE.permissionIsolation}`);
    return {
      datasetVersion: DATASET_VERSION,
      generatedAt: new Date().toISOString(),
      metrics,
      baseline: DATASET_BASELINE,
      passed: failures.length === 0,
      failures,
      cases,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
