import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { CompanyBrainService, CompanyBrainValidationError } from "./service.js";
import { extractText } from "./text.js";

function makeDocxWithXml(xmlBuffer: Buffer): Buffer {
  const name = Buffer.from("word/document.xml", "utf8");
  const compressed = deflateRawSync(xmlBuffer);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(xmlBuffer.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const centralOffset = local.length + compressed.length;
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(xmlBuffer.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  name.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, compressed, central, eocd]);
}

test("AC-05: concurrent Company Brain ingests and mutations preserve all documents and versions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "quack-ac05-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  const svc = new CompanyBrainService({
    dataDir: dir,
    embeddingProvider: {
      async embed(text) {
        await new Promise((r) => setTimeout(r, 15));
        return [text.length % 7, 1, 0, 0];
      },
    },
  });
  svc.load();
  const admin = { id: "admin", scopes: ["*"] };

  // 1. Concurrent distinct ingests
  await Promise.all([
    svc.ingest({ title: "Doc A", sourceUri: "kb://a.md", owner: "alice", scope: "company", content: "alpha unique content one" }),
    svc.ingest({ title: "Doc B", sourceUri: "kb://b.md", owner: "alice", scope: "company", content: "beta unique content two" }),
    svc.ingest({ title: "Doc C", sourceUri: "kb://c.md", owner: "alice", scope: "company", content: "gamma unique content three" }),
  ]);
  const docs = svc.listDocuments(admin, { includeSuperseded: true });
  assert.equal(docs.length, 3);

  // 2. Concurrent same-source versioning
  const [v1, v2] = await Promise.all([
    svc.ingest({ title: "Policy", sourceUri: "kb://policy.md", owner: "alice", scope: "company", content: "version one policy" }),
    svc.ingest({ title: "Policy", sourceUri: "kb://policy.md", owner: "alice", scope: "company", content: "version two policy" }),
  ]);
  assert.deepEqual([v1.version, v2.version].sort(), [1, 2]);
  const versions = svc.listDocuments(admin, { includeSuperseded: true }).filter((d) => d.metadata.sourceUri === "kb://policy.md");
  assert.equal(versions.length, 2);

  // 3. Reload from disk confirms persistence integrity
  const svcReloaded = new CompanyBrainService({ dataDir: dir });
  svcReloaded.load();
  assert.equal(svcReloaded.listDocuments(admin, { includeSuperseded: true }).length, 5);
});

test("AC-16: PDF and DOCX decompression bombs are rejected fail-closed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "quack-ac16-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  const MB = 1024 * 1024;
  const bombPayload = Buffer.alloc(20 * MB, 0x20);
  const compressed = deflateSync(bombPayload);
  // Craft PDF with bomb stream followed by benign literal text stream (must still fail!)
  const pdf = Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
    compressed,
    Buffer.from("\nendstream\nendobj\n(hello) Tj\n%%EOF\n", "latin1"),
  ]);
  assert.throws(() => extractText({ sourceType: "pdf", bytes: pdf }), /exceeds limit/i);

  const docx = makeDocxWithXml(Buffer.concat([Buffer.from("<w:document><w:body><w:p>"), bombPayload, Buffer.from("</w:p></w:body></w:document>")]));
  assert.throws(() => extractText({ sourceType: "docx", bytes: docx }), /exceeds limit/i);

  const svc = new CompanyBrainService({ dataDir: dir });
  await assert.rejects(
    () => svc.ingest({ title: "Bomb PDF", sourceUri: "kb://bomb.pdf", owner: "alice", scope: "company", bytes: pdf }),
    (err: unknown) => err instanceof CompanyBrainValidationError && /exceeds limit/i.test(err.message),
  );
});
