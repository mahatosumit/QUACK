/**
 * Company Brain service — ingestion, versioning, provenance, hybrid retrieval
 * and extractive grounded answering. Separate knowledge subsystem; no mission
 * runtime imports, no mission lifecycle coupling, no second brain in QUACK.
 */
import { createHash } from "node:crypto";
import { CompanyBrainStore, CompanyBrainStoreError } from "./store.js";
import {
  CHUNK_OVERLAP_CHARS,
  MAX_CHUNK_CHARS,
  chunkText,
  cosineSimilarity,
  estimateTokens,
  extractText,
  inferSourceType,
  localEmbedding,
  normalizeWhitespace,
  sha256Hex,
  splitSentences,
  tokenize,
} from "./text.js";
import type {
  Citation,
  CompanyBrainStats,
  CompanyChunk,
  CompanyDocument,
  CompanySourceType,
  ConflictNotice,
  GroundedAnswer,
  IngestInput,
  Principal,
  RetrievalDiagnostics,
  SearchHit,
  SearchQuery,
  SearchResult,
} from "./types.js";

export interface EmbeddingProvider {
  embed(text: string): Promise<readonly number[]> | readonly number[];
}

export interface CompanyBrainOptions {
  readonly dataDir: string;
  readonly embeddingProvider?: EmbeddingProvider;
  readonly now?: () => Date;
}

export class CompanyBrainValidationError extends Error {
  constructor(message: string) { super(message); this.name = "CompanyBrainValidationError"; }
}

const DEFAULT_LIMIT = 8;
const MIN_ANSWER_LEXICAL = 0.08;
const MIN_ANSWER_SEMANTIC = 0.45;

function iso(date: Date): string { return date.toISOString(); }
function clamp01(v: number): number { return Math.max(0, Math.min(1, v)); }

export function isAdminPrincipal(principal: Principal | undefined | null): boolean {
  if (!principal || typeof principal.id !== "string" || principal.id.trim().length === 0) return false;
  if (principal.id.trim().toLowerCase() === "anonymous") return false;
  if (!Array.isArray(principal.scopes)) return false;
  return principal.isAdmin === true || principal.scopes.includes("company-brain:admin") || principal.scopes.includes("*");
}

export function assertValidPrincipal(principal: Principal | undefined | null): asserts principal is Principal {
  if (
    !principal
    || typeof principal.id !== "string"
    || principal.id.trim().length === 0
    || principal.id.trim().toLowerCase() === "anonymous"
    || !Array.isArray(principal.scopes)
    || principal.scopes.some((s) => typeof s !== "string" || s.trim().length === 0)
  ) {
    throw new CompanyBrainValidationError("not authorized: valid authenticated principal is required");
  }
}

function scopeMatches(scopes: readonly string[], target: string, mode: "read" | "write"): boolean {
  if (mode === "read") {
    return scopes.includes(target) || scopes.includes(`read:${target}`) || scopes.includes(`write:${target}`);
  }
  return scopes.includes(target) || scopes.includes(`write:${target}`);
}

export function canAccessDocument(principal: Principal, doc: Pick<CompanyDocument, "owner" | "scope" | "accessTags">): boolean {
  if (!principal || typeof principal.id !== "string" || principal.id.trim().length === 0) return false;
  if (principal.id.trim().toLowerCase() === "anonymous" || !Array.isArray(principal.scopes)) return false;
  if (isAdminPrincipal(principal)) return true;
  if (doc.owner === principal.id) return true;
  if (doc.scope === "private") return doc.accessTags.some((tag) => scopeMatches(principal.scopes, tag, "read"));
  if (scopeMatches(principal.scopes, doc.scope, "read")) return true;
  return doc.accessTags.some((tag) => scopeMatches(principal.scopes, tag, "read"));
}

export function canWriteDocument(principal: Principal, targetOwner: string, scope: string): boolean {
  if (isAdminPrincipal(principal)) return true;
  if (principal.id !== targetOwner) return false;
  if (scope === "default" || scope === "private" || scope === `user:${principal.id}`) return true;
  return scopeMatches(principal.scopes, scope, "write");
}

export function canManageDocument(principal: Principal, doc: Pick<CompanyDocument, "owner">): boolean {
  return isAdminPrincipal(principal) || doc.owner === principal.id;
}

function assertSafeQuery(query: unknown): string {
  if (typeof query !== "string" || query.trim().length === 0) throw new CompanyBrainValidationError("query must be a non-empty string");
  if (query.length > 2000) throw new CompanyBrainValidationError("query exceeds 2000 characters");
  return query.trim();
}

export class CompanyBrainService {
  readonly store: CompanyBrainStore;
  private readonly now: () => Date;
  private readonly embeddingProvider: EmbeddingProvider;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: CompanyBrainOptions) {
    this.store = new CompanyBrainStore(options.dataDir);
    this.now = options.now ?? (() => new Date());
    this.embeddingProvider = options.embeddingProvider ?? { embed: (text) => localEmbedding(text) };
  }

  private runSerializedMutation<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.mutationQueue.then(() => fn());
    this.mutationQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  load(): void { this.store.load(); }

  private async embed(text: string): Promise<number[]> {
    const raw = await this.embeddingProvider.embed(text);
    const vector = Array.from(raw);
    if (vector.length === 0 || vector.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      throw new CompanyBrainValidationError("embedding provider returned a malformed vector");
    }
    return vector;
  }

  async ingest(input: IngestInput): Promise<{ document: CompanyDocument; duplicate: boolean; chunkCount: number; version: number }> {
    return this.runSerializedMutation(async () => {
      this.load();
      if (typeof input.title !== "string" || input.title.trim().length === 0 || input.title.length > 300) throw new CompanyBrainValidationError("title must be a non-empty string (max 300)");
      if (typeof input.sourceUri !== "string" || input.sourceUri.trim().length === 0 || input.sourceUri.length > 2048) throw new CompanyBrainValidationError("sourceUri must be a non-empty string (max 2048)");
      if (typeof input.owner !== "string" || input.owner.trim().length === 0 || input.owner.length > 128) throw new CompanyBrainValidationError("owner must be a non-empty string");
      const normalizedOwner = input.owner.trim();
      const scope = typeof input.scope === "string" && input.scope.trim() ? input.scope.trim() : "default";
      if (scope.length > 128) throw new CompanyBrainValidationError("scope is too long");
      if (input.principal !== undefined) {
        assertValidPrincipal(input.principal);
        if (!canWriteDocument(input.principal, normalizedOwner, scope)) {
          throw new CompanyBrainValidationError("not authorized to write document for this owner or scope");
        }
      }
      const accessTags = input.accessTags ?? [];
      if (!Array.isArray(accessTags) || accessTags.some((t) => typeof t !== "string" || t.length === 0 || t.length > 128)) throw new CompanyBrainValidationError("accessTags must be an array of non-empty strings");
      const sourceType: CompanySourceType = inferSourceType(input.sourceUri, input.mimeType, input.sourceType);
      if (input.content === undefined && input.bytes === undefined) throw new CompanyBrainValidationError("ingest requires content or bytes");
      let extracted: { text: string; parser: string; warnings: string[] };
      try {
        extracted = extractText({ sourceType, ...(input.content !== undefined ? { content: input.content } : {}), ...(input.bytes !== undefined ? { bytes: input.bytes } : {}) });
      } catch (err) {
        throw new CompanyBrainValidationError(err instanceof Error ? err.message : String(err));
      }
      const text = normalizeWhitespace(extracted.text);
      if (text.length < 1) throw new CompanyBrainValidationError("document contains no extractable text");
      const rawBytes = input.bytes !== undefined ? Buffer.from(input.bytes) : Buffer.from(input.content ?? "", "utf8");
      const checksum = sha256Hex(rawBytes);
      const sourceUri = input.sourceUri.trim();
      const existing = this.store.documentsList().filter((d) => d.owner === normalizedOwner && d.metadata.sourceUri === sourceUri && d.lifecycle !== "deleted");
      const latest = existing.slice().sort((a, b) => b.version - a.version)[0];
      if (latest && latest.metadata.checksum === checksum && latest.lifecycle === "active") {
        return { document: latest, duplicate: true, chunkCount: latest.chunkCount, version: latest.version };
      }
      const docId = latest?.id ?? `doc_${sha256Hex(`${normalizedOwner}\0${sourceUri}`).slice(0, 16)}`;
      const versions = this.store.documentsList().filter((d) => d.id === docId);
      const version = versions.length === 0 ? 1 : Math.max(...versions.map((d) => d.version)) + 1;
      const rawChunks = chunkText(text);
      if (rawChunks.length === 0) throw new CompanyBrainValidationError("document chunking produced no chunks");
      const seenHashes = new Set<string>();
      const chunks: CompanyChunk[] = [];
      let ordinal = 0;
      for (const chunkStr of rawChunks) {
        const contentHash = sha256Hex(chunkStr);
        if (seenHashes.has(contentHash)) continue; // dedupe identical chunks
        seenHashes.add(contentHash);
        chunks.push({
          id: `chk_${sha256Hex(`${docId}:${version}:${ordinal}:${contentHash}`).slice(0, 24)}`,
          documentId: docId,
          version,
          ordinal,
          text: chunkStr,
          tokenCount: estimateTokens(chunkStr),
          contentHash,
        });
        ordinal++;
      }
      const nowIso = iso(this.now());
      const doc: CompanyDocument = {
        id: docId,
        version,
        title: input.title.trim(),
        owner: normalizedOwner,
        scope,
        accessTags: [...new Set(accessTags)],
        metadata: {
          sourceType,
          sourceUri,
          mimeType: input.mimeType ?? `${sourceType === "markdown" ? "text/markdown" : `text/${sourceType}`}`,
          checksum,
          ingestedAt: nowIso,
          parser: extracted.parser,
          warnings: extracted.warnings,
        },
        lifecycle: "active",
        previousVersion: latest?.version ?? null,
        supersededByVersion: null,
        createdAt: latest?.createdAt ?? nowIso,
        updatedAt: nowIso,
        chunkCount: chunks.length,
      };
      const vectors = new Map<string, readonly number[]>();
      for (const existingChunk of this.store.chunksList()) {
        const vec = this.store.vectorFor(existingChunk.id);
        if (vec) vectors.set(existingChunk.id, vec);
      }
      for (const chunk of chunks) {
        vectors.set(chunk.id, await this.embed(chunk.text));
      }
      const updatedDocs = this.store.documentsList().map((d) =>
        d.id === docId && d.lifecycle === "active" ? { ...d, lifecycle: "superseded" as const, supersededByVersion: version, updatedAt: nowIso } : d);
      const newChunks = [...this.store.chunksList(), ...chunks];
      // Previous version chunks remain for pinned/history inspection; they are
      // excluded from latest retrieval by lifecycle filtering.
      this.store.replaceAll([...updatedDocs, doc], newChunks, vectors);
      return { document: doc, duplicate: false, chunkCount: chunks.length, version };
    });
  }

  listDocuments(principal: Principal, options: { includeSuperseded?: boolean; includeDeleted?: boolean } = {}): CompanyDocument[] {
    assertValidPrincipal(principal);
    this.load();
    return this.store.documentsList()
      .filter((d) => canAccessDocument(principal, d))
      .filter((d) => options.includeSuperseded || d.lifecycle === "active")
      .filter((d) => options.includeDeleted || d.lifecycle !== "deleted")
      .slice().sort((a, b) => a.title.localeCompare(b.title) || a.version - b.version);
  }

  getDocument(id: string, principal: Principal, version?: number): { document: CompanyDocument; chunks: CompanyChunk[] } | null {
    assertValidPrincipal(principal);
    this.load();
    const versions = this.store.documentsList().filter((d) => d.id === id && d.lifecycle !== "deleted" && canAccessDocument(principal, d));
    const doc = version !== undefined ? versions.find((d) => d.version === version) : versions.sort((a, b) => b.version - a.version)[0];
    if (!doc) return null;
    const chunks = this.store.chunksList().filter((c) => c.documentId === doc.id && c.version === doc.version);
    return { document: doc, chunks };
  }

  async deleteDocument(id: string, principal: Principal, version?: number): Promise<{ deleted: boolean; removedChunks: number; versionsAffected: number }> {
    assertValidPrincipal(principal);
    return this.runSerializedMutation(() => {
      this.load();
      const all = this.store.documentsList();
      const targetDocs = all.filter((d) => d.id === id && d.lifecycle !== "deleted" && (version === undefined || d.version === version));
      if (targetDocs.length === 0 || targetDocs.some((doc) => !canManageDocument(principal, doc))) {
        throw new CompanyBrainValidationError("not authorized or document not found");
      }
      const affectedIds = new Set(targetDocs.map((d) => `${d.id}:${d.version}`));
      const removedChunkIds = new Set(this.store.chunksList().filter((c) => affectedIds.has(`${c.documentId}:${c.version}`)).map((c) => c.id));
      const updatedDocs = all.map((d) => affectedIds.has(`${d.id}:${d.version}`) ? { ...d, lifecycle: "deleted" as const, updatedAt: iso(this.now()) } : d);
      const updatedChunks = this.store.chunksList().filter((c) => !removedChunkIds.has(c.id));
      const vectors = new Map<string, readonly number[]>();
      for (const chunk of updatedChunks) {
        const vec = this.store.vectorFor(chunk.id);
        if (vec) vectors.set(chunk.id, vec);
      }
      this.store.replaceAll(updatedDocs, updatedChunks, vectors);
      return { deleted: true, removedChunks: removedChunkIds.size, versionsAffected: targetDocs.length };
    });
  }

  async updateAccess(id: string, principal: Principal, patch: { owner?: string; scope?: string; accessTags?: readonly string[]; version?: number }): Promise<{ updated: number }> {
    assertValidPrincipal(principal);
    return this.runSerializedMutation(() => {
      this.load();
      const all = this.store.documentsList();
      const targets = all.filter((d) => d.id === id && d.lifecycle !== "deleted" && (patch.version === undefined || d.version === patch.version));
      if (targets.length === 0 || targets.some((doc) => !canManageDocument(principal, doc))) {
        throw new CompanyBrainValidationError("not authorized or document not found");
      }
      if (patch.owner !== undefined && (typeof patch.owner !== "string" || patch.owner.trim().length === 0)) throw new CompanyBrainValidationError("owner must be a non-empty string");
      if (patch.scope !== undefined && (typeof patch.scope !== "string" || patch.scope.trim().length === 0)) throw new CompanyBrainValidationError("scope must be a non-empty string");
      if (patch.accessTags !== undefined && (!Array.isArray(patch.accessTags) || patch.accessTags.some((t) => typeof t !== "string" || t.length === 0))) throw new CompanyBrainValidationError("accessTags must be an array of strings");
      const nowIso = iso(this.now());
      const updated = all.map((d) => targets.includes(d) ? { ...d, ...(patch.owner !== undefined ? { owner: patch.owner.trim() } : {}), ...(patch.scope !== undefined ? { scope: patch.scope.trim() } : {}), ...(patch.accessTags !== undefined ? { accessTags: [...new Set(patch.accessTags)] } : {}), updatedAt: nowIso } : d);
      const vectors = new Map<string, readonly number[]>();
      for (const chunk of this.store.chunksList()) { const vec = this.store.vectorFor(chunk.id); if (vec) vectors.set(chunk.id, vec); }
      this.store.replaceAll(updated, [...this.store.chunksList()], vectors);
      return { updated: targets.length };
    });
  }

  /** Recompute embeddings and chunk metadata hashes for one document or all. */
  async reindex(id: string | undefined, principal: Principal): Promise<{ documents: number; chunks: number }> {
    assertValidPrincipal(principal);
    return this.runSerializedMutation(async () => {
      this.load();
      let docs = this.store.documentsList().filter((d) => d.lifecycle !== "deleted" && (id === undefined || d.id === id));
      if (id !== undefined) {
        if (docs.length === 0 || docs.some((doc) => !canManageDocument(principal, doc))) {
          throw new CompanyBrainValidationError("not authorized or document not found");
        }
      } else {
        docs = docs.filter((doc) => canManageDocument(principal, doc));
      }
      const docVersions = new Set(docs.map((d) => `${d.id}:${d.version}`));
      const chunks = this.store.chunksList().map((c) => docVersions.has(`${c.documentId}:${c.version}`) ? { ...c, contentHash: sha256Hex(c.text), tokenCount: estimateTokens(c.text) } : c);
      const vectors = new Map<string, readonly number[]>();
      for (const chunk of this.store.chunksList()) { const vec = this.store.vectorFor(chunk.id); if (vec) vectors.set(chunk.id, vec); }
      for (const chunk of chunks) {
        if (docVersions.has(`${chunk.documentId}:${chunk.version}`)) vectors.set(chunk.id, await this.embed(chunk.text));
      }
      this.store.replaceAll([...this.store.documentsList()], chunks, vectors);
      return { documents: docs.length, chunks: chunks.filter((c) => docVersions.has(`${c.documentId}:${c.version}`)).length };
    });
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    this.load();
    const q = assertSafeQuery(query.query);
    const principal = query.principal;
    assertValidPrincipal(principal);
    const isAdmin = isAdminPrincipal(principal);
    const limit = Math.max(1, Math.min(query.limit ?? DEFAULT_LIMIT, 50));
    const mode = query.mode ?? "hybrid";
    if (mode !== "keyword" && mode !== "semantic" && mode !== "hybrid") throw new CompanyBrainValidationError("mode must be keyword, semantic or hybrid");
    const versionMode = query.versionMode ?? "latest";
    const started = Date.now();
    const allDocs = this.store.documentsList();
    const docByKey = new Map<string, CompanyDocument>();
    for (const d of allDocs) docByKey.set(`${d.id}:${d.version}`, d);
    let filteredOutByAccess = 0;
    let filteredOutByLifecycle = 0;
    const allChunks = this.store.chunksList();
    const allowedChunks: Array<{ chunk: CompanyChunk; doc: CompanyDocument; vector: readonly number[] }> = [];
    for (const chunk of allChunks) {
      const doc = docByKey.get(`${chunk.documentId}:${chunk.version}`);
      if (!doc) {
        if (isAdmin) filteredOutByLifecycle++;
        continue;
      }
      if (!canAccessDocument(principal, doc)) { filteredOutByAccess++; continue; }
      if (doc.lifecycle === "deleted") { filteredOutByLifecycle++; continue; }
      if (versionMode === "latest" && doc.lifecycle !== "active") { filteredOutByLifecycle++; continue; }
      if (versionMode === "pinned") {
        if (query.version === undefined || doc.version !== query.version) { filteredOutByLifecycle++; continue; }
      }
      const vector = this.store.vectorFor(chunk.id) ?? localEmbedding(chunk.text);
      allowedChunks.push({ chunk, doc, vector });
    }
    const queryTokens = tokenize(q);
    const queryLower = q.toLowerCase();
    const queryVector = mode === "keyword" ? [] : await this.embed(q);
    const N = allowedChunks.length;
    const avgdl = N > 0 ? allowedChunks.reduce((sum, c) => sum + Math.max(1, c.chunk.tokenCount), 0) / N : 1;
    const df = new Map<string, number>();
    for (const token of new Set(queryTokens)) {
      let count = 0;
      for (const item of allowedChunks) if (item.chunk.text.toLowerCase().includes(token)) count++;
      df.set(token, count);
    }
    const scored = allowedChunks.map((item) => {
      const textLower = item.chunk.text.toLowerCase();
      const chunkTokens = tokenize(item.chunk.text);
      const tfMap = new Map<string, number>();
      for (const t of chunkTokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
      let bm25 = 0;
      const k1 = 1.2, b = 0.75;
      const dl = Math.max(1, item.chunk.tokenCount);
      for (const token of queryTokens) {
        const tf = tfMap.get(token) ?? 0;
        if (tf === 0) continue;
        const n = df.get(token) ?? 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        bm25 += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgdl)));
      }
      const exactPhrase = q.length >= 4 && textLower.includes(queryLower);
      const coverage = queryTokens.length > 0 ? queryTokens.filter((t) => textLower.includes(t)).length / queryTokens.length : 0;
      const lexicalRaw = bm25 + (exactPhrase ? 1.5 : 0) + coverage * 0.5;
      const semanticRaw = mode === "keyword" || queryVector.length === 0 ? 0 : clamp01(cosineSimilarity(queryVector, item.vector));
      return { ...item, lexicalRaw, semanticRaw };
    });
    const maxLexical = scored.reduce((max, s) => Math.max(max, s.lexicalRaw), 0);
    const lexWeight = mode === "semantic" ? 0 : mode === "keyword" ? 1 : 0.55;
    const semWeight = mode === "keyword" ? 0 : mode === "semantic" ? 1 : 0.45;
    const ranked = scored.map((s) => {
      const lexicalScore = maxLexical > 0 ? s.lexicalRaw / maxLexical : 0;
      const score = mode === "keyword" ? lexicalScore : mode === "semantic" ? s.semanticRaw : clamp01(lexWeight * lexicalScore + semWeight * s.semanticRaw);
      return { ...s, lexicalScore, score };
    }).filter((s) => (mode === "semantic" ? s.semanticRaw > 0 : s.score > 0))
      .sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id));
    // Relative relevance cutoff: weak long-tail matches are not presented as
    // evidence (this improves precision and prevents irrelevant citations).
    const topScore = ranked[0]?.score ?? 0;
    const cutoff = Math.max(0.12, topScore * 0.35);
    const filteredRanked = ranked.filter((s) => s.score >= cutoff);
    // Rerank with a diversity cap: at most 2 chunks per document version.
    const hits: SearchHit[] = [];
    const perDoc = new Map<string, number>();
    for (const item of filteredRanked) {
      const key = `${item.doc.id}:${item.doc.version}`;
      if ((perDoc.get(key) ?? 0) >= 2) continue;
      perDoc.set(key, (perDoc.get(key) ?? 0) + 1);
      const citationId = `[${hits.length + 1}]`;
      hits.push({
        citationId, chunkId: item.chunk.id, documentId: item.doc.id, version: item.doc.version,
        title: item.doc.title, sourceUri: item.doc.metadata.sourceUri, sourceType: item.doc.metadata.sourceType,
        owner: item.doc.owner, scope: item.doc.scope, checksum: item.doc.metadata.checksum,
        ordinal: item.chunk.ordinal, text: item.chunk.text,
        quote: item.chunk.text.slice(0, 600),
        score: Number(item.score.toFixed(6)), lexicalScore: Number(item.lexicalScore.toFixed(6)),
        semanticScore: Number(item.semanticRaw.toFixed(6)), provenance: item.doc.metadata,
      });
      if (hits.length >= limit) break;
    }
    const diagnostics: RetrievalDiagnostics = {
      ...(isAdmin ? { candidateCount: allChunks.length, filteredOutByAccess } : {}),
      allowedCount: allowedChunks.length,
      filteredOutByLifecycle,
      mode,
      lexicalWeight: lexWeight,
      semanticWeight: semWeight,
      durationMs: Date.now() - started,
    };
    return { query: q, hits, diagnostics };
  }

  async answer(query: SearchQuery): Promise<GroundedAnswer> {
    const q = assertSafeQuery(query.query);
    const searchResult = await this.search({ ...query, limit: Math.max(query.limit ?? 5, 5) });
    if (searchResult.hits.length === 0) {
      return { query: q, answer: "I cannot answer this from the available authorized sources.", basis: "abstained", abstained: true, abstentionReason: "no authorized relevant evidence found", citations: [], conflicts: [], hits: [], diagnostics: searchResult.diagnostics };
    }
    const top = searchResult.hits[0]!;
    if (top.lexicalScore < MIN_ANSWER_LEXICAL && top.semanticScore < MIN_ANSWER_SEMANTIC) {
      return { query: q, answer: "I cannot answer this: the retrieved evidence is too weak to support a grounded claim.", basis: "abstained", abstained: true, abstentionReason: "evidence below grounding threshold", citations: [], conflicts: [], hits: searchResult.hits, diagnostics: searchResult.diagnostics };
    }
    const queryTokens = new Set(tokenize(q));
    interface CandidateSentence { hit: SearchHit; sentence: string; score: number; }
    const candidates: CandidateSentence[] = [];
    for (const hit of searchResult.hits) {
      for (const sentence of splitSentences(hit.text)) {
        const tokens = tokenize(sentence);
        if (tokens.length === 0) continue;
        const overlap = tokens.filter((t) => queryTokens.has(t)).length;
        if (overlap === 0 && hit.lexicalScore > 0) continue;
        if (overlap === 0 && hit.semanticScore < MIN_ANSWER_SEMANTIC) continue;
        candidates.push({ hit, sentence, score: hit.score + overlap * 0.25 + (sentence.toLowerCase().includes(q.toLowerCase()) ? 0.5 : 0) });
      }
    }
    if (candidates.length === 0) {
      return { query: q, answer: "I cannot answer this from the available authorized sources.", basis: "abstained", abstained: true, abstentionReason: "no supporting sentence found", citations: [], conflicts: [], hits: searchResult.hits, diagnostics: searchResult.diagnostics };
    }
    candidates.sort((a, b) => b.score - a.score || a.hit.citationId.localeCompare(b.hit.citationId));
    const selected: CandidateSentence[] = [];
    const seenSentences = new Set<string>();
    for (const c of candidates) {
      const key = c.sentence.toLowerCase().replace(/\s+/g, " ");
      if (seenSentences.has(key)) continue;
      seenSentences.add(key);
      selected.push(c);
      if (selected.length >= 3) break;
    }
    const citations: Citation[] = [];
    const citationByKey = new Map<string, Citation>();
    const parts: string[] = [];
    for (const c of selected) {
      const key = `${c.hit.documentId}:${c.hit.version}:${c.hit.chunkId}`;
      let citation = citationByKey.get(key);
      if (!citation) {
        const id = `[${citations.length + 1}]`;
        citation = {
          citationId: id, documentId: c.hit.documentId, version: c.hit.version, title: c.hit.title,
          sourceUri: c.hit.sourceUri, chunkId: c.hit.chunkId, quote: c.sentence,
          checksum: c.hit.provenance.checksum,
        };
        citations.push(citation);
        citationByKey.set(key, citation);
      }
      const withCitation = /[.!?]$/.test(c.sentence)
        ? `${c.sentence.slice(0, -1)} ${citation.citationId}${c.sentence.slice(-1)}`
        : `${c.sentence} ${citation.citationId}`;
      parts.push(withCitation);
    }
    const conflicts = this.detectConflicts(selected);
    const prefix = conflicts.length > 0
      ? `Sources conflict on this question; both cited positions are shown rather than choosing silently. ${conflicts.map((c) => c.detail).join(" ")}\n`
      : "";
    return {
      query: q,
      answer: `${prefix}${parts.join(" ")}`,
      basis: "direct-source-quotes",
      abstained: false,
      abstentionReason: null,
      citations,
      conflicts,
      hits: searchResult.hits,
      diagnostics: searchResult.diagnostics,
    };
  }

  private detectConflicts(selected: Array<{ hit: SearchHit; sentence: string }>): ConflictNotice[] {
    const conflicts: ConflictNotice[] = [];
    for (let i = 0; i < selected.length; i++) {
      for (let j = i + 1; j < selected.length; j++) {
        const a = selected[i]!, b = selected[j]!;
        if (a.hit.documentId === b.hit.documentId && a.hit.version === b.hit.version) continue;
        const tokensA = new Set(tokenize(a.sentence));
        const tokensB = new Set(tokenize(b.sentence));
        const inter = [...tokensA].filter((t) => tokensB.has(t)).length;
        const union = new Set([...tokensA, ...tokensB]).size;
        const jaccard = union > 0 ? inter / union : 0;
        if (jaccard < 0.25) continue;
        const numsA = (a.sentence.match(/\d+(?:\.\d+)?/g) ?? []).slice().sort().join(",");
        const numsB = (b.sentence.match(/\d+(?:\.\d+)?/g) ?? []).slice().sort().join(",");
        const negA = /\b(not|never|no|非|un)\b/i.test(a.sentence);
        const negB = /\b(not|never|no|非|un)\b/i.test(b.sentence);
        if ((numsA !== numsB && (numsA.length > 0 || numsB.length > 0)) || negA !== negB) {
          conflicts.push({
            documentIds: [a.hit.documentId, b.hit.documentId],
            detail: `Conflicting claims: "${a.sentence}" (${a.hit.title}) vs "${b.sentence}" (${b.hit.title}).`,
          });
        }
      }
    }
    return conflicts;
  }

  stats(principal: Principal): CompanyBrainStats {
    assertValidPrincipal(principal);
    this.load();
    const docs = this.store.documentsList().filter((d) => d.lifecycle !== "deleted");
    const visibleDocs = docs.filter((d) => canAccessDocument(principal, d));
    const visibleKeys = new Set(visibleDocs.map((d) => `${d.id}:${d.version}`));
    const chunks = this.store.chunksList().filter((c) => visibleKeys.has(`${c.documentId}:${c.version}`));
    return {
      documentVersions: visibleDocs.length,
      activeDocuments: visibleDocs.filter((d) => d.lifecycle === "active").length,
      chunks: chunks.length,
      scopes: [...new Set(visibleDocs.map((d) => d.scope))].sort(),
      owners: [...new Set(visibleDocs.map((d) => d.owner))].sort(),
      embeddings: chunks.filter((c) => this.store.vectorFor(c.id) !== undefined).length,
    };
  }

  diagnostics(query: SearchQuery): Promise<SearchResult> { return this.search(query); }
}

export { CompanyBrainStoreError };
