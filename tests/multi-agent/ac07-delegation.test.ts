// D1 / AC-07 Hybrid Delegated Execution Adversarial Regression Suite

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newMissionId } from "../../src/grants/grants.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { ProposalSchema } from "../../src/contracts/proposals.js";
import { DelegationBudgetSchema, EffectiveAuthorityEnvelopeSchema } from "../../src/contracts/delegation.js";
import type { AgentId, DelegationId, GrantId, MissionId } from "../../src/contracts/index.js";
import { DelegationRegistry } from "../../src/multi-agent/registry.js";
import { MultiAgentProjection } from "../../src/multi-agent/projection.js";
import { BudgetEscrowManager } from "../../src/multi-agent/budget-escrow.js";
import { MultiAgentSupervisor } from "../../src/multi-agent/supervisor.js";
import { Engine } from "../../src/engine/engine.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha(s: string | Uint8Array): string {
  return createHash("sha256").update(s).digest("hex");
}

function baseBudget() {
  return DelegationBudgetSchema.parse({
    maxPlannerTurns: 20,
    maxModelCalls: 30,
    maxTokens: 200_000,
    maxCapabilityCalls: 50,
    maxRetries: 5,
    maxExecutionTimeMs: 300_000,
    maxArtifactBytes: 10 * 1024 * 1024,
    maxConcurrentTasks: 3,
    maxSubprocesses: 2,
  });
}

function makeEnvelope(overrides: Partial<Parameters<typeof EffectiveAuthorityEnvelopeSchema.parse>[0]> = {}) {
  return EffectiveAuthorityEnvelopeSchema.parse({
    capabilities: ["fs"],
    constraints: { paths: ["**" as any] },
    riskCeiling: "write",
    isolationProfile: "sandboxed",
    allowHostExecution: false,
    budgetEscrow: DelegationBudgetSchema.parse({
      maxPlannerTurns: 5,
      maxModelCalls: 10,
      maxTokens: 20_000,
      maxCapabilityCalls: 10,
      maxRetries: 2,
      maxExecutionTimeMs: 60_000,
      maxArtifactBytes: 1024 * 1024,
      maxConcurrentTasks: 1,
      maxSubprocesses: 1,
    }),
    expiresAt: null,
    depth: 1,
    maxChildren: 1,
    ...overrides,
  });
}

test("D1 / AC-07: proposal-only default emits proposed state without FS/web side effects; synthetic capabilities fail closed", async () => {
  const dir = tempDir("forge-d1-prop-");
  try {
    const registry = new DelegationRegistry(join(dir, "registry.json"));
    const projection = new MultiAgentProjection(baseBudget());
    const escrow = new BudgetEscrowManager(baseBudget());
    const parentMissionId = newMissionId();
    const childMissionId = newMissionId();
    const delegationId = "del_01HZZ000000000000000000010" as DelegationId;
    const grantId = "grt_01HZZ000000000000000000010" as GrantId;
    const ledger = new Ledger({ dataDir: dir, missionId: parentMissionId, writer: { pid: 1, host: "test" } });
    const supervisor = new MultiAgentSupervisor({ dataDir: dir, registry, projection, budgetManager: escrow, parentLedger: ledger });
    const env = makeEnvelope({ capabilities: ["fs", "web_fetch", "doc_parse"] });

    registry.registerDelegation({
      delegationId, parentDelegationId: null, rootMissionId: parentMissionId, parentMissionId, childMissionId,
      parentAgentId: "parent" as AgentId, childAgentId: "child" as AgentId, depth: 1, ancestorPath: [delegationId],
      childIncarnationEpoch: 1, grantId, grantRevision: 1, effectiveAuthorityHash: "0".repeat(64) as any, effectiveEnvelope: env,
      status: "authorized", issuedAt: new Date().toISOString() as any, expiresAt: null, containerId: null, hostPid: null,
      revokedAt: null, revocationReason: null, activeChildCount: 0, totalDescendantCount: 0,
    });
    const authRec = {
      kind: "delegation.authorized",
      author: "runtime",
      ts: new Date().toISOString(),
      body: {
        delegationId, parentDelegationId: null, parentMissionId, childMissionId,
        parentAgentId: "parent", childAgentId: "child", depth: 1, ancestorPath: [delegationId],
        grantId, grantRevision: 1, effectiveAuthorityHash: "0".repeat(64), effectiveEnvelope: env,
        budgetEscrow: env.budgetEscrow, newAvailableTokens: 180_000,
      },
    } as any;
    ledger.append(authRec);
    projection.applyRecord(authRec);
    escrow.atomicReserveEscrow(delegationId, env.budgetEscrow);

    const host = await supervisor.activateChild(delegationId);
    const caller = { agentId: "child" as AgentId, delegationId, incarnationEpoch: 1 };

    // 1. Default proposalOnly does NOT execute side effects
    const propRes = await supervisor.executeChildProposal(
      delegationId,
      ProposalSchema.parse({ capability: "fs", args: { op: "write", path: "should-not-exist.txt", contentRef: sha("x") } }),
      caller,
      { proposalOnly: true },
    );
    assert.equal(propRes.ok, true);
    assert.equal(propRes.lifecycleState, "proposed");
    assert.equal(propRes.verified, false);
    assert.equal(existsSync(join(host.childWorkspaceRoot, "should-not-exist.txt")), false);

    // 2. Unsupported capability (passes Gate under paths grant, fails closed at ChildRuntimeHost default branch)
    const unsupRes = await host.dispatch(
      ProposalSchema.parse({ capability: "doc_parse", args: { path: "note.pdf" } }),
      caller,
    );
    assert.equal(unsupRes.ok, false);
    assert.equal(unsupRes.lifecycleState, "unsupported");
    assert.equal(unsupRes.verified, false);

    // 3. Symlink/junction escape in child workspace is blocked by ProcessJail realpath check
    const outsideDir = tempDir("forge-d1-outside-");
    try {
      const linkPath = join(host.childWorkspaceRoot, "escape-link");
      let linked = false;
      try {
        symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
        linked = true;
      } catch {}
      if (linked) {
        const bytes = new TextEncoder().encode("escape");
        const ref = sha(bytes);
        host.stageArtifact(ref, bytes);
        const escRes = await host.dispatch(
          ProposalSchema.parse({ capability: "fs", args: { op: "write", path: "escape-link/pwn.txt", contentRef: ref } }),
          caller,
        );
        assert.equal(escRes.ok, false);
        assert.equal(escRes.lifecycleState, "blocked");
        assert.equal(existsSync(join(outsideDir, "pwn.txt")), false);
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D1 / AC-07: real child web_fetch executes genuine HTTP request and fails closed when disallowed/unavailable", async () => {
  const dir = tempDir("forge-d1-web-");
  const server = createServer((req, res) => {
    if (req.url === "/err") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("server failure");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("REAL_LOCAL_HTTP_BODY");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port as number;

  try {
    const registry = new DelegationRegistry(join(dir, "registry.json"));
    const projection = new MultiAgentProjection(baseBudget());
    const escrow = new BudgetEscrowManager(baseBudget());
    const parentMissionId = newMissionId();
    const childMissionId = newMissionId();
    const delegationId = "del_01HZZ000000000000000000011" as DelegationId;
    const grantId = "grt_01HZZ000000000000000000011" as GrantId;
    const ledger = new Ledger({ dataDir: dir, missionId: parentMissionId, writer: { pid: 1, host: "test" } });
    const supervisor = new MultiAgentSupervisor({
      dataDir: dir, registry, projection, budgetManager: escrow, parentLedger: ledger,
      webFetcher: async (url) => {
        const u = new URL(url);
        const r = await fetch(`http://127.0.0.1:${port}${u.pathname}`);
        const buf = new Uint8Array(await r.arrayBuffer());
        return { status: r.status, body: buf, effectiveUrl: url, truncated: false, redirectBlocked: false };
      },
    });
    const env = makeEnvelope({
      capabilities: ["web_fetch"],
      constraints: { hosts: ["api.example.test"] },
      riskCeiling: "network",
      isolationProfile: "sandboxed-network",
    });

    registry.registerDelegation({
      delegationId, parentDelegationId: null, rootMissionId: parentMissionId, parentMissionId, childMissionId,
      parentAgentId: "parent" as AgentId, childAgentId: "child" as AgentId, depth: 1, ancestorPath: [delegationId],
      childIncarnationEpoch: 1, grantId, grantRevision: 1, effectiveAuthorityHash: "0".repeat(64) as any, effectiveEnvelope: env,
      status: "authorized", issuedAt: new Date().toISOString() as any, expiresAt: null, containerId: null, hostPid: null,
      revokedAt: null, revocationReason: null, activeChildCount: 0, totalDescendantCount: 0,
    });
    const authRec = {
      kind: "delegation.authorized",
      author: "runtime",
      ts: new Date().toISOString(),
      body: {
        delegationId, parentDelegationId: null, parentMissionId, childMissionId,
        parentAgentId: "parent", childAgentId: "child", depth: 1, ancestorPath: [delegationId],
        grantId, grantRevision: 1, effectiveAuthorityHash: "0".repeat(64), effectiveEnvelope: env,
        budgetEscrow: env.budgetEscrow, newAvailableTokens: 180_000,
      },
    } as any;
    ledger.append(authRec);
    projection.applyRecord(authRec);
    escrow.atomicReserveEscrow(delegationId, env.budgetEscrow);

    await supervisor.activateChild(delegationId);
    const caller = { agentId: "child" as AgentId, delegationId, incarnationEpoch: 1 };

    const realFetchRes = await supervisor.executeChildProposal(
      delegationId,
      ProposalSchema.parse({ capability: "web_fetch", args: { url: "https://api.example.test/data", extractMode: "raw" } }),
      caller,
    );
    assert.equal(realFetchRes.ok, true);
    assert.equal(realFetchRes.lifecycleState, "verified");
    assert.equal(realFetchRes.verified, true);
    const out = realFetchRes.output as { contentRef: string; byteLength: number };
    assert.equal(out.byteLength, Buffer.byteLength("REAL_LOCAL_HTTP_BODY"));
    assert.equal(out.contentRef, sha("REAL_LOCAL_HTTP_BODY"));

    // HTTP 500 must fail honestly (never return synthetic HTTP 200)
    const badFetchRes = await supervisor.executeChildProposal(
      delegationId,
      ProposalSchema.parse({ capability: "web_fetch", args: { url: "https://api.example.test/err", extractMode: "raw" } }),
      caller,
    );
    assert.equal(badFetchRes.ok, false);
    assert.equal(badFetchRes.lifecycleState, "failed");
    assert.equal(badFetchRes.verified, false);

    // Disallowed host fails closed at ProcessJail
    const unallowedRes = await supervisor.executeChildProposal(
      delegationId,
      ProposalSchema.parse({ capability: "web_fetch", args: { url: "https://example.invalid/blocked", extractMode: "raw" } }),
      caller,
    );
    assert.equal(unallowedRes.ok, false);
    assert.equal(unallowedRes.lifecycleState, "blocked");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D1 / AC-07: Engine rejects parentMissionId mismatch and runs hybrid execute flow cleanly", async () => {
  const dir = tempDir("forge-d1-eng-");
  const ws = tempDir("forge-d1-ws-");
  mkdirSync(join(ws, "src"), { recursive: true });
  try {
    const registry = new DelegationRegistry(join(dir, "registry.json"));
    const projection = new MultiAgentProjection(baseBudget());
    const escrow = new BudgetEscrowManager(baseBudget());
    const dummyLedger = new Ledger({ dataDir: dir, missionId: newMissionId(), writer: { pid: 1, host: "test" } });
    const supervisor = new MultiAgentSupervisor({ dataDir: dir, registry, projection, budgetManager: escrow, parentLedger: dummyLedger });
    const parentEnvelope = EffectiveAuthorityEnvelopeSchema.parse({
      capabilities: ["fs", "delegate"],
      constraints: { paths: ["**" as any] },
      riskCeiling: "write",
      isolationProfile: "sandboxed",
      allowHostExecution: false,
      budgetEscrow: baseBudget(),
      expiresAt: null,
      depth: 0,
      maxChildren: 3,
    });

    const payload = "hello from engine execute mode";
    const ref = sha(payload);
    let step = 0;
    const engine = new Engine({
      dataDir: dir,
      workspaceRoot: ws,
      supervisor,
      multiAgentProjection: projection,
      parentEnvelope,
      modelFn: {
        async *complete() {
          step++;
          if (step === 1) {
            const childMissionId = newMissionId();
            const wrongParent = newMissionId();
            const delId = "del_01HZZ000000000000000000022" as DelegationId;
            const grtId = "grt_01HZZ000000000000000000022" as GrantId;
            yield { type: "content", sha256: ref, base64: Buffer.from(payload).toString("base64") } as any;
            yield {
              type: "proposal",
              proposal: {
                capability: "delegate",
                args: {
                  delegationId: delId,
                  parentDelegationId: null,
                  parentMissionId: wrongParent,
                  childMissionId,
                  parentAgentId: "parent",
                  childAgentId: "child",
                  incarnationEpoch: 1,
                  grantId: grtId,
                  grantRevision: 1,
                  requestedAuthority: { capabilities: ["fs"], constraints: { paths: ["**" as any] } },
                  requestedBudget: makeEnvelope().budgetEscrow,
                  expiry: null,
                  topologyMetadata: { depth: 1, ancestorPath: [delId] },
                  executionMode: "execute",
                  childAction: { capability: "fs", args: { op: "write", path: "out.txt", contentRef: ref } },
                },
              },
              meta: { rationale: "delegate execute test", citations: [] },
            } as any;
          } else {
            yield { type: "text-delta", text: "done" } as any;
          }
        },
      },
    });
    const h = await engine.openConfiguredMission({
      intent: "delegate test",
      authorityLevel: "custom",
      verificationLevel: "basic",
      customGrants: [
        { capability: "delegate", constraints: {} },
        { capability: "fs", constraints: { paths: ["**" as any] } },
      ],
    });
    const res = await engine.executeMission(h);
    assert.ok(res);
    const okRec = h.store.read().find((r) => r.kind === "observation.verify");
    assert.equal(okRec, undefined, "mismatched parentMissionId must never produce verified observation");
    const authRec = h.store.read().find((r) => r.kind === "delegation.authorized");
    assert.equal(authRec, undefined, "mismatched parentMissionId must reject before recording delegation.authorized or reserving escrow");
    assert.equal(supervisor.getBudgetManager().getEscrow("del_01HZZ000000000000000000022" as DelegationId), undefined, "mismatched parentMissionId must leave zero escrow reservation");
    h.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});
