import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  CompanyBrainService,
  CompanyBrainValidationError,
  canAccessDocument,
  chunkText,
  extractDocxText,
  extractPdfText,
  localEmbedding,
  runCompanyBrainEvaluation,
} from "./index.js";

function tmpDir(): string { return mkdtempSync(join(tmpdir(), "quack-company-brain-")); }

function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = deflateRawSync(Buffer.from(content, "utf8"));
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(content), 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(Buffer.byteLength(content), 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test("Company Brain: ingestion, provenance, chunk dedup and durable reload", async () => {
  const dir = tmpDir();
  try {
    const service = new CompanyBrainService({ dataDir: dir });
    const owner = { id: "alice", scopes: ["company"] };
    const ingested = await service.ingest({
      title: "Refund Policy", sourceUri: "kb://refunds.md", sourceType: "markdown", mimeType: "text/markdown",
      owner: "alice", scope: "company", accessTags: ["support"],
      content: "# Refund Policy\n\nCustomers may request a refund within 30 days.\n\nCustomers may request a refund within 30 days.\n\nRefunds take 5 business days.",
    });
    assert.equal(ingested.duplicate, false);
    assert.equal(ingested.version, 1);
    assert.equal(ingested.document.id, "doc_" + ingested.document.id.slice(4));
    assert.equal(ingested.document.metadata.checksum.length, 64);
    assert.equal(ingested.document.metadata.parser, "markdown-plain-v1");
    assert.ok(ingested.chunkCount >= 1);
    const docs = service.listDocuments(owner);
    assert.equal(docs.length, 1);
    const detail = service.getDocument(ingested.document.id, owner)!;
    assert.equal(detail.chunks.length, ingested.chunkCount);
    assert.ok(detail.chunks.every((c) => c.contentHash.length === 64));
    // exact duplicate ingestion returns existing without new version
    const dup = await service.ingest({
      title: "Refund Policy", sourceUri: "kb://refunds.md", sourceType: "markdown",
      owner: "alice", scope: "company", content: "# Refund Policy\n\nCustomers may request a refund within 30 days.\n\nCustomers may request a refund within 30 days.\n\nRefunds take 5 business days.",
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.version, 1);
    // restart durable load
    const service2 = new CompanyBrainService({ dataDir: dir });
    assert.equal(service2.listDocuments(owner).length, 1);
    assert.equal(service2.stats(owner).chunks, ingested.chunkCount);
    assert.equal(service2.stats(owner).embeddings, ingested.chunkCount);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Company Brain: document versioning preserves history while latest retrieval uses active version", async () => {
  const dir = tmpDir();
  try {
    const service = new CompanyBrainService({ dataDir: dir });
    const owner = { id: "alice", scopes: ["company"] };
    const v1 = await service.ingest({ title: "Deploy Guide", sourceUri: "kb://deploy.md", owner: "alice", scope: "company", content: "The deployment timeout is 10 seconds." });
    const v2 = await service.ingest({ title: "Deploy Guide", sourceUri: "kb://deploy.md", owner: "alice", scope: "company", content: "The deployment timeout is 45 seconds." });
    assert.equal(v2.version, 2);
    assert.equal(v2.document.previousVersion, 1);
    const all = service.listDocuments(owner, { includeSuperseded: true });
    assert.equal(all.length, 2);
    assert.equal(all.find((d) => d.version === 1)!.lifecycle, "superseded");
    assert.equal(all.find((d) => d.version === 1)!.supersededByVersion, 2);
    assert.equal(service.listDocuments(owner).length, 1);
    const latest = await service.search({ query: "deployment timeout", principal: owner });
    assert.ok(latest.hits.every((h) => h.version === 2));
    const pinned = await service.search({ query: "deployment timeout", principal: owner, versionMode: "pinned", version: 1 });
    assert.ok(pinned.hits.length > 0);
    assert.ok(pinned.hits.every((h) => h.version === 1));
    const answer = await service.answer({ query: "deployment timeout", principal: owner });
    assert.match(answer.answer, /45 seconds/);
    assert.ok(answer.citations.every((c) => c.version === 2));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Company Brain: permission isolation filters access before scoring; admin lifecycle controls", async () => {
  const dir = tmpDir();
  try {
    const service = new CompanyBrainService({ dataDir: dir });
    const company = { id: "alice", scopes: ["company"] };
    const board = { id: "board-member", scopes: ["board"] };
    await service.ingest({ title: "Public Handbook", sourceUri: "kb://handbook.md", owner: "alice", scope: "company", content: "Company holidays are 12 days." });
    const secret = await service.ingest({ title: "Board Budget", sourceUri: "kb://board.md", owner: "board-owner", scope: "board", accessTags: ["board"], content: "The secret acquisition budget is 77 million dollars." });
    assert.equal(canAccessDocument(company, { owner: "board-owner", scope: "board", accessTags: ["board"] }), false);
    const deniedSearch = await service.search({ query: "acquisition budget", principal: company });
    assert.equal(deniedSearch.hits.length, 0);
    assert.equal(deniedSearch.diagnostics.filteredOutByAccess, undefined, "non-admin must not observe filteredOutByAccess count");
    assert.equal(deniedSearch.diagnostics.candidateCount, undefined, "non-admin must not observe total candidateCount");
    const adminSearch = await service.search({ query: "acquisition budget", principal: { id: "admin", scopes: ["company-brain:admin"], isAdmin: true } });
    assert.ok((adminSearch.diagnostics.filteredOutByAccess ?? 0) === 0);
    assert.ok((adminSearch.diagnostics.candidateCount ?? 0) >= 2);
    const deniedAnswer = await service.answer({ query: "acquisition budget", principal: company });
    assert.equal(deniedAnswer.abstained, true);
    assert.equal(deniedAnswer.citations.length, 0);
    const boardAnswer = await service.answer({ query: "acquisition budget", principal: board });
    assert.equal(boardAnswer.abstained, false);
    assert.match(boardAnswer.answer, /77 million/);
    // owner cannot delete another owner's doc without wildcard scope
    await assert.rejects(() => service.deleteDocument(secret.document.id, company), CompanyBrainValidationError);
    // reindex recomputes embeddings/hashes
    const re = await service.reindex(undefined, { id: "admin", scopes: ["*"] });
    assert.equal(re.documents, 2);
    // access update is governed by ownership/admin
    const changed = await service.updateAccess(secret.document.id, { id: "admin", scopes: ["*"] }, { owner: "alice", scope: "company" });
    assert.equal(changed.updated, 1);
    const afterAccess = await service.answer({ query: "acquisition budget", principal: company });
    assert.equal(afterAccess.abstained, false);
    assert.match(afterAccess.answer, /77 million/);
    // delete removes chunks and hides document
    const del = await service.deleteDocument(secret.document.id, { id: "admin", scopes: ["*"] });
    assert.equal(del.deleted, true);
    assert.ok(del.removedChunks >= 1);
    assert.equal(service.listDocuments({ id: "admin", scopes: ["*"] }).some((d) => d.id === secret.document.id), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Company Brain: keyword/semantic/hybrid retrieval, diagnostics, grounded answer, conflicts and abstention", async () => {
  const dir = tmpDir();
  try {
    const service = new CompanyBrainService({ dataDir: dir });
    const p = { id: "reader", scopes: ["*"] };
    await service.ingest({ title: "Vendor A", sourceUri: "kb://a.md", owner: "ops", scope: "company", content: "The vendor API timeout is 30 seconds." });
    await service.ingest({ title: "Vendor B", sourceUri: "kb://b.md", owner: "ops", scope: "company", content: "The vendor API timeout is 60 seconds." });
    await service.ingest({ title: "Shipping", sourceUri: "kb://ship.md", owner: "ops", scope: "company", content: "Express shipping takes 1 to 2 business days." });
    for (const mode of ["keyword", "semantic", "hybrid"] as const) {
      const res = await service.search({ query: "express shipping", principal: p, mode });
      assert.ok(res.hits.length > 0, `mode ${mode} returns hits`);
      assert.equal(res.diagnostics.mode, mode);
      assert.equal(res.hits[0]!.sourceUri, "kb://ship.md");
    }
    const answer = await service.answer({ query: "How long does express shipping take?", principal: p });
    assert.equal(answer.abstained, false);
    assert.equal(answer.basis, "direct-source-quotes");
    assert.match(answer.answer, /1 to 2 business days/);
    assert.ok(answer.citations.length >= 1);
    assert.ok(answer.citations[0]!.quote.includes("1 to 2 business days"));
    const conflict = await service.answer({ query: "What is the vendor API timeout?", principal: p });
    assert.equal(conflict.abstained, false);
    assert.ok(conflict.conflicts.length >= 1, "conflicting numeric claims are surfaced");
    assert.match(conflict.answer, /Sources conflict/);
    const abstain = await service.answer({ query: "What is the capital of Mars?", principal: p });
    assert.equal(abstain.abstained, true);
    assert.match(abstain.answer, /cannot answer/i);
    assert.equal(abstain.citations.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Company Brain: format extraction supports markdown/html/json/csv/pdf/docx with fail-closed text errors", async () => {
  const dir = tmpDir();
  try {
    const service = new CompanyBrainService({ dataDir: dir });
    const owner = { id: "alice", scopes: ["company"] };
    const html = await service.ingest({ title: "Web Page", sourceUri: "https://example.test/page", sourceType: "html", owner: "alice", content: "<html><script>evil()</script><body><h1>Title</h1><p>Hello &amp; welcome.</p></body></html>" });
    assert.match(service.getDocument(html.document.id, owner)!.chunks.map((c) => c.text).join(" "), /Hello & welcome/);
    const json = await service.ingest({ title: "Data", sourceUri: "kb://data.json", sourceType: "json", owner: "alice", content: '{"policy":{"retentionDays":30},"owner":"ops"}' });
    assert.match(service.getDocument(json.document.id, owner)!.chunks.map((c) => c.text).join(" "), /retentionDays: 30/);
    const csv = await service.ingest({ title: "Table", sourceUri: "kb://table.csv", sourceType: "csv", owner: "alice", content: "name,value\nalpha,1\nbeta,2" });
    assert.match(service.getDocument(csv.document.id, owner)!.chunks.map((c) => c.text).join(" "), /alpha \| 1/);
    const pdfText = extractPdfText(Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf (Hello PDF evidence) Tj ET\nendstream\nendobj\n", "latin1"));
    assert.match(pdfText.text, /Hello PDF evidence/);
    assert.throws(() => extractPdfText(Buffer.from("%PDF-1.4\n", "latin1")), /no extractable text/);
    const docx = makeZip({ "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p></w:body></w:document>" });
    assert.match(extractDocxText(docx).text, /Hello DOCX/);
    const docxDoc = await service.ingest({ title: "Doc", sourceUri: "kb://doc.docx", owner: "alice", bytes: docx });
    assert.match(service.getDocument(docxDoc.document.id, owner)!.chunks.map((c) => c.text).join(" "), /Hello DOCX/);
    assert.throws(() => extractDocxText(Buffer.from("not a zip")), /not a DOCX/);
    // invalid inputs fail closed
    await assert.rejects(() => service.ingest({ title: "", sourceUri: "kb://x", owner: "alice", content: "x" }), CompanyBrainValidationError);
    await assert.rejects(() => service.ingest({ title: "x", sourceUri: "", owner: "alice", content: "x" }), CompanyBrainValidationError);
    await assert.rejects(() => service.ingest({ title: "x", sourceUri: "kb://x", owner: "alice", content: "" }), CompanyBrainValidationError);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Company Brain: chunking is deterministic and bounded; corrupt store fails closed", async () => {
  assert.deepEqual(chunkText("A short paragraph.\n\nSecond paragraph."), chunkText("A short paragraph.\n\nSecond paragraph."));
  const long = Array.from({ length: 300 }, (_, i) => `Sentence ${i} discusses policy detail and evidence.`).join(" ");
  const chunks = chunkText(long);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= 1000));
  const dir = tmpDir();
  try {
    const service = new CompanyBrainService({ dataDir: dir });
    await service.ingest({ title: "Doc", sourceUri: "kb://doc", owner: "alice", content: "Some evidence." });
    writeFileSync(join(dir, "company-brain", "store.json"), "{corrupt", "utf8");
    assert.throws(() => new CompanyBrainService({ dataDir: dir }).load(), /corrupt/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Company Brain evaluation v1 passes retrieval, citation, grounding, abstention, conflict and permission baselines", async () => {
  const result = await runCompanyBrainEvaluation();
  assert.equal(result.datasetVersion, "company-brain-eval-v1");
  assert.equal(result.passed, true, `evaluation failures: ${result.failures.join("; ")}`);
  assert.ok(result.metrics.precisionAt3 >= 0.8);
  assert.ok(result.metrics.recallAt3 >= 0.9);
  assert.ok(result.metrics.mrr >= 0.8);
  assert.equal(result.metrics.citationCorrectness, 1);
  assert.equal(result.metrics.groundedness, 1);
  assert.equal(result.metrics.unsupportedClaimRate, 0);
  assert.equal(result.metrics.abstentionQuality, 1);
  assert.equal(result.metrics.permissionIsolation, 1);
  assert.equal(result.metrics.answerCoverage, 1);
  assert.equal(result.cases.length, 10);
  const denied = result.cases.find((c) => c.id === "permission-isolation-denied")!;
  assert.equal(denied.forbiddenSourceLeaked, false);
  assert.equal(denied.abstained, true);
});
