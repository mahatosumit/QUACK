/** Company Brain — separate, provenance-aware knowledge subsystem.
 *  This module intentionally has no dependency on the QUACK mission runtime or
 *  FORGE lifecycle; it is a knowledge library exposed through defined APIs. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [k: string]: JsonValue };

export type CompanyDocumentLifecycle = "active" | "superseded" | "deleted";
export type CompanySourceType = "text" | "markdown" | "html" | "pdf" | "docx" | "json" | "csv" | "web";

export interface Principal {
  readonly id: string;
  /** Explicit scopes/tags or roles ("company-brain:admin", "read:<scope>", "write:<scope>", or "<scope>"). */
  readonly scopes: readonly string[];
  readonly isAdmin?: boolean;
}

export interface CompanyDocumentMetadata {
  readonly sourceType: CompanySourceType;
  readonly sourceUri: string;
  readonly mimeType: string;
  readonly checksum: string;
  readonly ingestedAt: string;
  readonly parser: string;
  readonly warnings: readonly string[];
}

export interface CompanyDocument {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly owner: string;
  readonly scope: string;
  readonly accessTags: readonly string[];
  readonly metadata: CompanyDocumentMetadata;
  readonly lifecycle: CompanyDocumentLifecycle;
  readonly previousVersion: number | null;
  readonly supersededByVersion: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly chunkCount: number;
}

export interface CompanyChunk {
  readonly id: string;
  readonly documentId: string;
  readonly version: number;
  readonly ordinal: number;
  readonly text: string;
  readonly tokenCount: number;
  readonly contentHash: string;
}

export interface IngestInput {
  readonly title: string;
  readonly sourceUri: string;
  readonly sourceType?: CompanySourceType;
  readonly mimeType?: string;
  readonly owner: string;
  readonly scope?: string;
  readonly accessTags?: readonly string[];
  readonly content?: string;
  readonly bytes?: Uint8Array;
  readonly metadata?: Record<string, JsonValue>;
  /** Optional authenticated caller principal; when supplied, enforces owner & write-scope authorization. */
  readonly principal?: Principal;
}

export interface SearchQuery {
  readonly query: string;
  readonly principal: Principal;
  readonly limit?: number;
  readonly mode?: "keyword" | "semantic" | "hybrid";
  /** latest (default) excludes superseded versions; all includes every version; pinned requires version. */
  readonly versionMode?: "latest" | "all" | "pinned";
  readonly version?: number;
}

export interface RetrievalDiagnostics {
  /** Omitted (undefined) for non-admin principals to prevent unauthorized document count inference. */
  readonly candidateCount?: number;
  readonly allowedCount: number;
  /** Omitted (undefined) for non-admin principals to prevent unauthorized document existence/count leaks. */
  readonly filteredOutByAccess?: number;
  readonly filteredOutByLifecycle: number;
  readonly mode: "keyword" | "semantic" | "hybrid";
  readonly lexicalWeight: number;
  readonly semanticWeight: number;
  readonly durationMs: number;
}

export interface SearchHit {
  readonly citationId: string;
  readonly chunkId: string;
  readonly documentId: string;
  readonly version: number;
  readonly title: string;
  readonly sourceUri: string;
  readonly sourceType: CompanySourceType;
  readonly owner: string;
  readonly scope: string;
  readonly checksum: string;
  readonly ordinal: number;
  readonly text: string;
  readonly quote: string;
  readonly score: number;
  readonly lexicalScore: number;
  readonly semanticScore: number;
  readonly provenance: CompanyDocumentMetadata;
}

export interface SearchResult {
  readonly query: string;
  readonly hits: readonly SearchHit[];
  readonly diagnostics: RetrievalDiagnostics;
}

export interface Citation {
  readonly citationId: string;
  readonly documentId: string;
  readonly version: number;
  readonly title: string;
  readonly sourceUri: string;
  readonly chunkId: string;
  readonly quote: string;
  readonly checksum: string;
}

export interface ConflictNotice {
  readonly documentIds: readonly string[];
  readonly detail: string;
}

export interface GroundedAnswer {
  readonly query: string;
  readonly answer: string;
  readonly basis: "direct-source-quotes" | "abstained";
  readonly abstained: boolean;
  readonly abstentionReason: string | null;
  readonly citations: readonly Citation[];
  readonly conflicts: readonly ConflictNotice[];
  readonly hits: readonly SearchHit[];
  readonly diagnostics: RetrievalDiagnostics;
}

export interface CompanyBrainStats {
  readonly documentVersions: number;
  readonly activeDocuments: number;
  readonly chunks: number;
  readonly scopes: readonly string[];
  readonly owners: readonly string[];
  readonly embeddings: number;
}
