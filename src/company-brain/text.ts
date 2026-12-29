/** Text extraction, chunking, tokenisation and deterministic embeddings for
 *  the Company Brain subsystem. No external dependencies; bounded everywhere. */
import { createHash } from "node:crypto";
import { inflateRawSync, inflateSync } from "node:zlib";
import type { CompanySourceType } from "./types.js";

export const MAX_INGEST_BYTES = 8 * 1024 * 1024;
export const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_PDF_TOTAL_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_DOCUMENT_CHARS = 2_000_000;
export const MAX_CHUNK_CHARS = 1000;
export const CHUNK_OVERLAP_CHARS = 150;
export const EMBEDDING_DIMENSIONS = 256;

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function stripXmlTags(xml: string): string {
  return xml
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'");
}

/** Minimal DOCX reader: reads the central directory, inflates/decompresses
 *  word/document.xml and strips WordprocessingML tags. Fails closed on
 *  malformed archives. */
export function extractDocxText(bytes: Uint8Array): { text: string; parser: string } {
  const buf = Buffer.from(bytes);
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error("not a DOCX/ZIP archive");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66_000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("DOCX archive has no central directory");
  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  let target: { method: number; compressedSize: number; localOffset: number } | null = null;
  for (let i = 0; i < entryCount && offset + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error("corrupt DOCX central directory");
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    if (name === "word/document.xml") target = { method, compressedSize, localOffset };
    offset += 46 + nameLen + extraLen + commentLen;
  }
  if (!target) throw new Error("DOCX has no word/document.xml");
  const lo = target.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) throw new Error("corrupt DOCX local header");
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const start = lo + 30 + nameLen + extraLen;
  if (start > buf.length || target.compressedSize > buf.length - start) {
    throw new Error("corrupt DOCX entry bounds");
  }
  const compressed = buf.subarray(start, start + target.compressedSize);
  let xml: Buffer;
  if (target.method === 0) {
    if (compressed.byteLength > MAX_DECOMPRESSED_BYTES) throw new Error(`DOCX entry exceeds max decompressed bytes (${MAX_DECOMPRESSED_BYTES})`);
    xml = compressed;
  } else if (target.method === 8) {
    try {
      xml = inflateRawSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError) {
        throw new Error(`DOCX decompressed content exceeds limit (${MAX_DECOMPRESSED_BYTES} bytes)`);
      }
      throw err;
    }
  } else throw new Error(`unsupported DOCX compression method ${target.method}`);
  const text = normalizeWhitespace(stripXmlTags(xml.toString("utf8")));
  if (text.length > MAX_DOCUMENT_CHARS) throw new Error(`document exceeds max characters (${MAX_DOCUMENT_CHARS})`);
  return { text, parser: "docx-minizip" };
}

function decodePdfString(raw: string): string {
  return raw
    .replace(/\\([nrtbf()\\])/g, (_m, ch: string) => ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" }[ch] ?? ch))
    .replace(/\\([0-7]{1,3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/** Minimal, bounded PDF text extractor for text-layer PDFs (literal strings
 *  in Tj/TJ operators, optionally inside FlateDecode streams). Scanned/image
 *  PDFs and unsupported encodings fail closed with an explicit error. */
export function extractPdfText(bytes: Uint8Array): { text: string; parser: string; warnings: string[] } {
  const buf = Buffer.from(bytes);
  if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error("not a PDF file");
  const warnings: string[] = [];
  const pieces: string[] = [];
  const raw = buf.toString("latin1");
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  let scanned = 0;
  const collect = (content: string): void => {
    const out: string[] = [];
    const textRe = /\(((?:\\[\s\S]|[^\\()])*)\)\s*Tj|\[((?:\\[\s\S]|[^\\\]])*)\]\s*TJ/g;
    let m: RegExpExecArray | null;
    while ((m = textRe.exec(content)) !== null) {
      if (m[1] !== undefined) out.push(decodePdfString(m[1]));
      if (m[2] !== undefined) {
        const arr = m[2];
        const partRe = /\(((?:\\[\s\S]|[^\\()])*)\)/g;
        let pm: RegExpExecArray | null;
        while ((pm = partRe.exec(arr)) !== null) out.push(decodePdfString(pm[1]!));
      }
    }
    if (out.length > 0) pieces.push(out.join("").replace(/\s+/g, " "));
  };
  let totalDecompressed = 0;
  while ((match = streamRe.exec(raw)) !== null && scanned < 2000) {
    scanned++;
    const headerStart = Math.max(0, match.index - 300);
    const header = raw.slice(headerStart, match.index);
    const dictStart = header.lastIndexOf("<<");
    const dict = dictStart >= 0 ? header.slice(dictStart) : "";
    const streamBytes = Buffer.from(match[1]!, "latin1");
    if (/\/FlateDecode/.test(dict) && !/\/Subtype\s*\/Image/.test(dict)) {
      const remaining = MAX_PDF_TOTAL_DECOMPRESSED_BYTES - totalDecompressed;
      if (remaining <= 0) {
        throw new Error(`PDF decompressed content exceeds limit (${MAX_PDF_TOTAL_DECOMPRESSED_BYTES} bytes)`);
      }
      let inflated: Buffer;
      try {
        inflated = inflateSync(streamBytes, { maxOutputLength: remaining });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError) {
          throw new Error(`PDF decompressed stream exceeds limit (${MAX_PDF_TOTAL_DECOMPRESSED_BYTES} bytes)`);
        }
        warnings.push("failed to inflate PDF stream");
        continue;
      }
      totalDecompressed += inflated.byteLength;
      collect(inflated.toString("latin1"));
    } else if (!/\/Subtype\s*\/Image/.test(dict) && !/\/Filter/.test(dict)) {
      collect(match[1]!);
    }
  }
  // PDFs with uncompressed content streams outside object streams
  if (pieces.length === 0) collect(raw);
  const text = normalizeWhitespace(pieces.join("\n"));
  if (text.length > MAX_DOCUMENT_CHARS) throw new Error(`document exceeds max characters (${MAX_DOCUMENT_CHARS})`);
  if (text.length === 0) throw new Error("PDF contains no extractable text layer (scanned/encrypted/unsupported encoding); refusing to fabricate content");
  return { text, parser: "pdf-literal-text-v1", warnings };
}

export function htmlToText(html: string): string {
  const withoutScripts = html.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const withBreaks = withoutScripts.replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]+>/g, " ");
  const decoded = stripped
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&mdash;/g, "—").replace(/&ndash;/g, "–");
  return normalizeWhitespace(decoded);
}

export function inferSourceType(sourceUri: string, mimeType?: string, explicit?: CompanySourceType): CompanySourceType {
  if (explicit) return explicit;
  const mime = (mimeType ?? "").toLowerCase();
  if (mime === "application/pdf") return "pdf";
  if (mime.includes("wordprocessingml")) return "docx";
  if (mime === "text/html") return "html";
  if (mime === "application/json") return "json";
  if (mime === "text/csv") return "csv";
  if (mime === "text/markdown") return "markdown";
  const lower = sourceUri.toLowerCase().split("?")[0]!;
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".csv")) return "csv";
  return "text";
}

export function extractText(input: {
  sourceType: CompanySourceType;
  content?: string;
  bytes?: Uint8Array;
}): { text: string; parser: string; warnings: string[] } {
  const warnings: string[] = [];
  if (input.bytes !== undefined) {
    if (input.bytes.byteLength > MAX_INGEST_BYTES) throw new Error(`ingestion exceeds max bytes (${MAX_INGEST_BYTES})`);
    if (input.sourceType === "pdf") return extractPdfText(input.bytes);
    if (input.sourceType === "docx") {
      const { text, parser } = extractDocxText(input.bytes);
      return { text, parser, warnings };
    }
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
    return extractText({ sourceType: input.sourceType, content: decoded });
  }
  const content = input.content ?? "";
  if (content.length > MAX_DOCUMENT_CHARS) throw new Error(`document exceeds max characters (${MAX_DOCUMENT_CHARS})`);
  if (input.bytes !== undefined && input.sourceType === "pdf") return extractPdfText(input.bytes);
  switch (input.sourceType) {
    case "html":
    case "web":
      return { text: htmlToText(content), parser: "html-strip-v1", warnings };
    case "json": {
      try {
        const parsed: unknown = JSON.parse(content);
        const flatten = (value: unknown, prefix = ""): string[] => {
          if (value === null || typeof value !== "object") return [`${prefix}${String(value ?? "null")}`];
          if (Array.isArray(value)) return value.flatMap((v, i) => flatten(v, `${prefix}[${i}] `));
          return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => flatten(v, `${prefix}${k}: `));
        };
        return { text: normalizeWhitespace(flatten(parsed).join("\n")), parser: "json-flatten-v1", warnings };
      } catch { return { text: normalizeWhitespace(content), parser: "json-raw-fallback", warnings: ["JSON parse failed; ingested as raw text"] }; }
    }
    case "csv":
      return { text: normalizeWhitespace(content.replace(/,/g, " | ")), parser: "csv-table-v1", warnings };
    default:
      return { text: normalizeWhitespace(content), parser: `${input.sourceType}-plain-v1`, warnings };
  }
}

const STOPWORDS = new Set([
  "a","an","the","is","are","was","were","be","been","being","am","do","does","did","of","to","for","and","or",
  "in","on","at","by","from","with","as","that","this","these","those","it","its","what","which","who","whom",
  "how","when","where","why","many","much","long","take","takes","must","should","will","would","can","could",
  "may","might","have","has","had","i","you","we","they","he","she","his","her","their","our","your","my",
]);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9_'-]*/g) ?? []).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.trim().split(/\s+/).filter(Boolean).length * 1.3));
}

/** Deterministic paragraph/sentence-aware chunker with bounded overlap. */
export function chunkText(text: string): string[] {
  const normalized = normalizeWhitespace(text);
  if (!normalized) return [];
  const paragraphs = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const units: string[] = [];
  for (const para of paragraphs) {
    if (para.length <= MAX_CHUNK_CHARS) { units.push(para); continue; }
    const sentences = para.match(/[^.!?]+[.!?]+(\s+|$)|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [para];
    let buf = "";
    for (const sentence of sentences) {
      if (sentence.length > MAX_CHUNK_CHARS) {
        if (buf) { units.push(buf); buf = ""; }
        for (let i = 0; i < sentence.length; i += MAX_CHUNK_CHARS - CHUNK_OVERLAP_CHARS) {
          units.push(sentence.slice(i, i + MAX_CHUNK_CHARS));
        }
        continue;
      }
      if ((buf + " " + sentence).trim().length > MAX_CHUNK_CHARS && buf) { units.push(buf); buf = ""; }
      buf = buf ? `${buf} ${sentence}` : sentence;
    }
    if (buf) units.push(buf);
  }
  const chunks: string[] = [];
  let current = "";
  for (const unit of units) {
    if (!current) { current = unit; continue; }
    if ((current + "\n" + unit).length <= MAX_CHUNK_CHARS) { current = `${current}\n${unit}`; continue; }
    chunks.push(current);
    const tail = current.slice(-CHUNK_OVERLAP_CHARS);
    current = (tail + "\n" + unit).length <= MAX_CHUNK_CHARS ? `${tail}\n${unit}`.trim() : unit;
  }
  if (current) chunks.push(current);
  // Bound number of chunks per document.
  return chunks.slice(0, 2000);
}

/** Deterministic local feature-hashing embedding (256 dims, L2 normalised).
 *  Used as the offline baseline and as a deterministic fallback; callers can
 *  inject a governed embedding provider. */
export function localEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenize(text);
  const features: Array<[string, number]> = [];
  for (const token of tokens) {
    features.push([`w:${token}`, 1]);
    const padded = `^${token}$`;
    for (let i = 0; i + 2 < padded.length; i++) features.push([`c:${padded.slice(i, i + 3)}`, 0.35]);
  }
  for (const [feature, weight] of features) {
    const hash = createHash("sha256").update(feature).digest();
    const index = hash.readUInt32BE(0) % EMBEDDING_DIMENSIONS;
    const sign = (hash[4]! & 1) === 0 ? 1 : -1;
    vector[index] = vector[index]! + sign * weight;
  }
  let norm = 0;
  for (const v of vector) norm += v * v;
  norm = Math.sqrt(norm);
  return norm === 0 ? vector : vector.map((v) => v / norm);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\n+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pieces = trimmed.match(/[^.!?]+[.!?]+(\s+|$)|[^.!?]+$/g);
    if (!pieces) { out.push(trimmed); continue; }
    for (const piece of pieces) {
      const sentence = piece.trim();
      if (sentence.length > 0) out.push(sentence);
    }
  }
  return out;
}
