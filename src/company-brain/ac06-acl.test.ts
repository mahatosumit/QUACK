import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanyBrainService, CompanyBrainValidationError } from "./index.js";
import { createQuackSystem } from "../distributions/swe-system.js";
import { QuackHttpServer } from "../server/index.js";

test("D2 / AC-06: direct CompanyBrainService ACLs (anonymous, invalid, owner, shared reader/writer, cross-owner delete, admin, existence/count leaks, concurrent permission changes)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quack-cb-d2-svc-"));
  try {
    const svc = new CompanyBrainService({ dataDir: dir });

    // 1. Anonymous and invalid identities fail closed across read, search, stats, delete, updateAccess, reindex
    for (const bad of [
      { id: "", scopes: [] },
      { id: "   ", scopes: ["company"] },
      { id: "anonymous", scopes: ["company"] },
      { id: "Anonymous", scopes: ["*"] },
    ]) {
      assert.throws(() => svc.listDocuments(bad), CompanyBrainValidationError);
      assert.throws(() => svc.getDocument("doc_missing", bad), CompanyBrainValidationError);
      assert.throws(() => svc.stats(bad), CompanyBrainValidationError);
      await assert.rejects(() => svc.search({ query: "secret", principal: bad }), CompanyBrainValidationError);
      await assert.rejects(() => svc.deleteDocument("doc_missing", bad), CompanyBrainValidationError);
      await assert.rejects(() => svc.updateAccess("doc_missing", bad, { scope: "public" }), CompanyBrainValidationError);
      await assert.rejects(() => svc.reindex(undefined, bad), CompanyBrainValidationError);
    }

    // 2. Owner ingests confidential & shared documents
    const alice = { id: "alice", scopes: ["write:team"] };
    const sharedReader = { id: "bob", scopes: ["read:team"] };
    const sharedWriter = { id: "carol", scopes: ["write:team"] };
    const admin = { id: "sec-admin", scopes: ["company-brain:admin"], isAdmin: true };

    const priv = await svc.ingest({
      title: "Alice Private Key Notes",
      sourceUri: "kb://alice-priv.md",
      owner: "alice",
      scope: "private",
      content: "Project Phoenix master vault code is 998811.",
      principal: alice,
    });
    const shared = await svc.ingest({
      title: "Team Onboarding",
      sourceUri: "kb://team-guide.md",
      owner: "alice",
      scope: "team",
      content: "Team standup runs daily at 09:30 UTC.",
      principal: alice,
    });

    // 3. Shared reader can read/search shared docs ONLY; cannot write/ingest into shared scope; cannot delete/updateAccess/reindex another owner's doc
    assert.equal(svc.listDocuments(sharedReader).map((d) => d.id).join(","), shared.document.id);
    assert.equal(svc.getDocument(priv.document.id, sharedReader), null);
    assert.equal(svc.getDocument("doc_nonexistent_id", sharedReader), null);

    const bobSearch = await svc.search({ query: "Phoenix vault 998811", principal: sharedReader });
    assert.equal(bobSearch.hits.length, 0, "pre-ranking ACL filter must exclude private doc");
    assert.equal(bobSearch.diagnostics.candidateCount, undefined, "non-admin must never observe candidateCount");
    assert.equal(bobSearch.diagnostics.filteredOutByAccess, undefined, "non-admin must never observe filteredOutByAccess");

    await assert.rejects(
      () => svc.ingest({ title: "Reader Spoof", sourceUri: "kb://r.md", owner: "bob", scope: "team", content: "unauthorized", principal: sharedReader }),
      CompanyBrainValidationError,
    );
    await assert.rejects(
      () => svc.ingest({ title: "Owner Spoof", sourceUri: "kb://spoof.md", owner: "alice", scope: "team", content: "spoofed", principal: sharedWriter }),
      CompanyBrainValidationError,
    );

    // Existence-oracle parity: deleting existing Alice doc vs nonexistent doc throws the EXACT same error for Bob
    let errExisting = "";
    let errMissing = "";
    try { await svc.deleteDocument(priv.document.id, sharedReader); } catch (e) { errExisting = (e as Error).message; }
    try { await svc.deleteDocument("doc_definitely_missing", sharedReader); } catch (e) { errMissing = (e as Error).message; }
    assert.equal(errExisting, errMissing);
    assert.match(errExisting, /not authorized or document not found/i);

    await assert.rejects(() => svc.deleteDocument(shared.document.id, sharedReader), /not authorized or document not found/);
    await assert.rejects(() => svc.deleteDocument(shared.document.id, sharedWriter), /not authorized or document not found/);
    await assert.rejects(() => svc.updateAccess(shared.document.id, sharedWriter, { scope: "public" }), /not authorized or document not found/);
    await assert.rejects(() => svc.reindex(shared.document.id, sharedReader), /not authorized or document not found/);

    // 4. Shared writer CAN ingest their own doc into "team" scope and delete their OWN doc, without colliding with Alice's sourceUri
    const carolDoc = await svc.ingest({
      title: "Carol Shared Note",
      sourceUri: "kb://team-guide.md", // same sourceUri as Alice's, partitioned by owner!
      owner: "carol",
      scope: "team",
      content: "Carol owns her own version of team-guide.",
      principal: sharedWriter,
    });
    assert.equal(carolDoc.duplicate, false);
    assert.notEqual(carolDoc.document.id, shared.document.id, "sourceUri must partition by owner");
    assert.equal(svc.getDocument(shared.document.id, alice)?.document.title, "Team Onboarding");

    // 5. Concurrent permission changes + search remain consistent and never corrupt store
    const [, concurrentSearch] = await Promise.all([
      svc.updateAccess(priv.document.id, alice, { scope: "team" }),
      svc.search({ query: "standup daily", principal: sharedReader }),
    ]);
    assert.ok(concurrentSearch.hits.some((h) => h.documentId === shared.document.id));

    // 6. Owner and admin delete work cleanly; admin diagnostics include totals
    const admStats = svc.stats(admin);
    assert.ok(admStats.documentVersions >= 3);
    const admSearch = await svc.search({ query: "Phoenix", principal: admin });
    assert.ok(typeof admSearch.diagnostics.candidateCount === "number");
    const delByOwner = await svc.deleteDocument(carolDoc.document.id, sharedWriter);
    assert.equal(delByOwner.deleted, true);
    const delByAdmin = await svc.deleteDocument(priv.document.id, admin);
    assert.equal(delByAdmin.deleted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D2 / AC-06: HTTP API derives authenticated non-wildcard principal, fails closed on anonymous, and blocks cross-owner mutations/oracles", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "quack-cb-d2-http-"));
  const system = createQuackSystem({ dataDir, workspaceRoot: process.cwd() });

  // Server 1: authentication=false -> Company Brain HTTP routes MUST STILL fail closed (no anonymous wildcard!)
  const anonServer = new QuackHttpServer({ system, port: 0, authentication: false });
  // Server 2: multi-principal authenticated server (zero wildcard '*')
  const aliceTok = "tok-alice-secret-1";
  const bobTok = "tok-bob-secret-2";
  const adminTok = "tok-admin-secret-3";
  const authServer = new QuackHttpServer({
    system,
    port: 0,
    authentication: true,
    companyBrainPrincipals: {
      [aliceTok]: { id: "alice", scopes: ["write:team"] },
      [bobTok]: { id: "bob", scopes: ["read:team"] },
      [adminTok]: { id: "cb-admin", scopes: ["company-brain:admin"], isAdmin: true },
    },
  });

  try {
    await anonServer.start();
    const anonRes = await fetch(`${anonServer.address().url}/company-brain/documents`);
    assert.equal(anonRes.status, 401);

    await authServer.start();
    const base = authServer.address().url;

    // Unauthenticated / bad token fails with 401
    assert.equal((await fetch(`${base}/company-brain/stats`)).status, 401);
    assert.equal((await fetch(`${base}/company-brain/stats`, { headers: { authorization: "Bearer wrong-token" } })).status, 401);

    // Alice cannot spoof owner="bob"
    const spoofRes = await fetch(`${base}/company-brain/documents`, {
      method: "POST",
      headers: { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Spoofed", owner: "bob", scope: "team", content: "spoofed owner" }),
    });
    assert.equal(spoofRes.status, 403);

    // Alice ingests shared team doc & private doc
    const aliceSharedRes = await fetch(`${base}/company-brain/documents`, {
      method: "POST",
      headers: { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Team Notes", sourceUri: "kb://team-notes.md", scope: "team", content: "Sprint goal is AC-06 closure." }),
    });
    assert.equal(aliceSharedRes.status, 201);
    const aliceSharedId = ((await aliceSharedRes.json()) as { document: { id: string } }).document.id;

    const alicePrivRes = await fetch(`${base}/company-brain/documents`, {
      method: "POST",
      headers: { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Alice Secret", sourceUri: "kb://alice-secret.md", scope: "private", content: "Confidential merger token 445566." }),
    });
    assert.equal(alicePrivRes.status, 201);
    const alicePrivId = ((await alicePrivRes.json()) as { document: { id: string } }).document.id;

    // Bob (read:team) sees Team Notes, NOT Alice Secret, and search diagnostics redact candidateCount/filteredOutByAccess
    const bobList = (await (await fetch(`${base}/company-brain/documents`, { headers: { authorization: `Bearer ${bobTok}` } })).json()) as { documents: Array<{ id: string }> };
    assert.deepEqual(bobList.documents.map((d) => d.id), [aliceSharedId]);
    const bobSearch = (await (await fetch(`${base}/company-brain/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${bobTok}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "Confidential merger 445566" }),
    })).json()) as { hits: unknown[]; diagnostics: Record<string, unknown> };
    assert.equal(bobSearch.hits.length, 0);
    assert.equal("candidateCount" in bobSearch.diagnostics, false);
    assert.equal("filteredOutByAccess" in bobSearch.diagnostics, false);

    // Bob (shared reader) cannot delete Alice's shared doc OR private doc; status/error match missing doc
    const bobDelShared = await fetch(`${base}/company-brain/documents/${encodeURIComponent(aliceSharedId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${bobTok}` },
    });
    const bobDelMissing = await fetch(`${base}/company-brain/documents/doc_missing_999`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${bobTok}` },
    });
    assert.equal(bobDelShared.status, 403);
    assert.equal(bobDelMissing.status, 403);
    assert.equal(await bobDelShared.text(), await bobDelMissing.text());

    // Admin can manage & delete cleanly
    const adminDel = await fetch(`${base}/company-brain/documents/${encodeURIComponent(alicePrivId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${adminTok}` },
    });
    assert.equal(adminDel.status, 200);
  } finally {
    await anonServer.stop();
    await authServer.stop();
    await system.airm.shutdown();
    await system.dnpl.shutdown();
    await system.ucp.runtime.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
