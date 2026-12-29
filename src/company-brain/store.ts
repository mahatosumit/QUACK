import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { CompanyChunk, CompanyDocument } from "./types.js";

export interface CompanyBrainStoreFile {
  readonly version: 1;
  readonly documents: readonly CompanyDocument[];
  readonly chunks: readonly CompanyChunk[];
  readonly vectors: Readonly<Record<string, readonly number[]>>;
}

export class CompanyBrainStoreError extends Error {
  constructor(message: string) { super(message); this.name = "CompanyBrainStoreError"; }
}

export class CompanyBrainStore {
  readonly filePath: string;
  private documents: CompanyDocument[] = [];
  private chunks: CompanyChunk[] = [];
  private vectors = new Map<string, readonly number[]>();
  private loaded = false;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "company-brain", "store.json");
  }

  load(): void {
    if (this.loaded) return;
    if (!existsSync(this.filePath)) { this.loaded = true; return; }
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(this.filePath, "utf8")); } catch { throw new CompanyBrainStoreError("company brain store is corrupt; refusing to load"); }
    if (typeof parsed !== "object" || parsed === null || (parsed as { version?: unknown }).version !== 1) {
      throw new CompanyBrainStoreError("company brain store version is unsupported; refusing to load");
    }
    const file = parsed as Partial<CompanyBrainStoreFile>;
    if (!Array.isArray(file.documents) || !Array.isArray(file.chunks) || typeof file.vectors !== "object" || file.vectors === null) {
      throw new CompanyBrainStoreError("company brain store shape is invalid; refusing to load");
    }
    this.documents = file.documents as CompanyDocument[];
    this.chunks = file.chunks as CompanyChunk[];
    for (const [id, vector] of Object.entries(file.vectors as Record<string, readonly number[]>)) {
      if (Array.isArray(vector) && vector.length > 0) this.vectors.set(id, vector);
    }
    this.loaded = true;
  }

  documentsList(): readonly CompanyDocument[] { return this.documents; }
  chunksList(): readonly CompanyChunk[] { return this.chunks; }
  vectorFor(chunkId: string): readonly number[] | undefined { return this.vectors.get(chunkId); }

  replaceAll(documents: CompanyDocument[], chunks: CompanyChunk[], vectors: Map<string, readonly number[]>): void {
    this.documents = documents;
    this.chunks = chunks;
    this.vectors = vectors;
    this.persist();
  }

  setVector(chunkId: string, vector: readonly number[]): void { this.vectors.set(chunkId, vector); }

  persist(): void {
    const file: CompanyBrainStoreFile = {
      version: 1,
      documents: this.documents,
      chunks: this.chunks,
      vectors: Object.fromEntries(this.vectors),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(file), "utf8");
      renameSync(temp, this.filePath);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* ignore */ }
      throw error;
    }
  }
}
