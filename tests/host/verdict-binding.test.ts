import type { Sha256Hex, Argv } from "../../src/contracts/index.js";
import type { GrantId } from "../../src/contracts/index.js";
import type { WorkspacePath } from "../../src/contracts/index.js";
// F-03 regression: allow verdicts must be bound to the exact proposal,
// resolved constraints, proposal id and mission context.
import test from "node:test";
import assert from "node:assert/strict";
import { CapabilityHost, VerdictMismatchError } from "../../src/capability-host/host.js";
import type { CapabilityImpl, DispatchContext } from "../../src/capability-host/types.js";
import type { ForgeRecord, Proposal, Grant } from "../../src/contracts/index.js";
import { evaluateProposal, computeVerdictDigest, type GateVerdict } from "../../src/gate/gate.js";

const noopEnv = {
  identity: { type: "local" as const, hostFingerprint: "a".repeat(64) as Sha256Hex as any },
  exec: async () => ({ exit: 0, signal: null, outputHandle: "h", durationMs: 1 }),
  output: () => ({ bytes: new Uint8Array(), truncated: false }),
  readFile: () => new Uint8Array(),
  putFile: () => ({ afterHash: "a".repeat(64) }),
  realpath: (p: string) => p,
  mkdir: () => {},
};

function makeHost(events: ForgeRecord[], ran: { count: number }) {
  const impl: CapabilityImpl = {
    manifest: {
      id: "fs", version: "1.0.0", purpose: "test", environments: ["local"],
      proposalKind: "fs", constraintsVocab: ["paths"], concurrency: "parallel",
      idempotent: true, riskClass: ["write"], provenance: { pack: "core", hash: ("0".repeat(64)) as Sha256Hex },
    },
    async run(proposal) {
      ran.count++;
      return {
        observationKind: "observation.fs",
        observation: { op: "write", path: (proposal as any).args.path, beforeHash: null, afterHash: "b".repeat(64), diffRef: null },
      };
    },
  };
  return new CapabilityHost({
    capabilities: new Map([["fs", impl]]),
    timeoutFor: () => 5_000,
    append: (input) => {
      const rec = { id: `rec_${events.length}`, seq: events.length + 1, ...input } as unknown as ForgeRecord;
      events.push(rec);
      return rec;
    },
    environment: () => noopEnv as unknown as DispatchContext["environment"],
  });
}

const MISSION = "mis_01HZZ000000000000000000000";
const PROPOSAL_ID = "rec_01HZZ000000000000000000001";
const GRANT: Grant = {
  id: ("grt_01HZZ000000000000000000001") as GrantId,
  missionId: MISSION as any,
  capability: "fs",
  constraints: { paths: [("src/**") as WorkspacePath] },
  expiresAt: null,
  issuer: "envelope",
  parentGrantId: null,
};
const PROPOSAL: Proposal = {
  capability: "fs",
  args: { op: "write", path: ("src/x.ts") as WorkspacePath, contentRef: ("a".repeat(64)) as Sha256Hex },
};
const ctx = (extra: Partial<DispatchContext> = {}): DispatchContext => ({
  workspaceRoot: ".",
  environment: noopEnv as unknown as DispatchContext["environment"],
  environmentKind: "local",
  secrets: new Map(),
  capture: () => "c".repeat(64),
  artifactBytes: () => new Uint8Array(),
  criterionResolver: () => null,
  signal: new AbortController().signal,
  missionId: MISSION,
  ...extra,

      urlAuthority: () => false,});

function allowVerdict(proposal: Proposal = PROPOSAL, proposalId = PROPOSAL_ID, missionId = MISSION): GateVerdict & { type: "allow" } {
  const v = evaluateProposal(proposal, { rationale: "test", citations: [] }, {
    grants: [GRANT],
    resolvePath: { resolveReal: (p) => p },
    proposalId,
    missionId,
  });
  assert.equal(v.type, "allow", `expected allow, got ${JSON.stringify(v)}`);
  return v as GateVerdict & { type: "allow" };
}

test("F-03: legitimate gate verdict with full binding dispatches exactly once", async () => {
  const events: ForgeRecord[] = [];
  const ran = { count: 0 };
  const host = makeHost(events, ran);
  const obs = await host.execute(PROPOSAL, allowVerdict(), PROPOSAL_ID, ctx());
  assert.equal(ran.count, 1);
  assert.equal(obs.kind, "observation.fs");
});

test("F-03: verdict issued for different args is refused (no effect, no dispatch)", async () => {
  const events: ForgeRecord[] = [];
  const ran = { count: 0 };
  const host = makeHost(events, ran);
  const other: Proposal = { capability: "fs", args: { op: "write", path: ("src/other.ts") as WorkspacePath, contentRef: ("b".repeat(64)) as Sha256Hex } };
  const verdict = allowVerdict(other);
  await assert.rejects(() => host.execute(PROPOSAL, verdict, PROPOSAL_ID, ctx()), (e: any) => {
    assert.ok(e instanceof VerdictMismatchError);
    assert.match(e.message, /verdict arguments do not match proposal/);
    return true;
  });
  assert.equal(ran.count, 0);
  assert.equal(events.length, 0);
});

test("F-03: tampered resolved paths / hosts / argv are refused by digest binding", async () => {
  const ran = { count: 0 };
  const host = makeHost([], ran);
  for (const mutate of [
    (v: any) => { v.resolved.paths = ["src/**"]; },
    (v: any) => { v.resolved.hosts = ["evil.example"]; },
    (v: any) => { v.resolved.argv = ["evil"]; },
  ]) {
    const v = structuredClone(allowVerdict()) as any;
    mutate(v);
    await assert.rejects(() => host.execute(PROPOSAL, v, PROPOSAL_ID, ctx()), (e: any) => {
      assert.ok(e instanceof VerdictMismatchError);
      assert.match(e.message, /digest does not match proposal binding/);
      return true;
    });
  }
  assert.equal(ran.count, 0);
});

test("F-03: missing/malformed digest, proposal binding and mission binding are refused", async () => {
  const ran = { count: 0 };
  const host = makeHost([], ran);
  const base = allowVerdict();

  const noDigest = structuredClone(base) as any;
  delete noDigest.proposalDigest;
  await assert.rejects(() => host.execute(PROPOSAL, noDigest, PROPOSAL_ID, ctx()), /missing or malformed verdict proposal digest/);

  const malformed = { ...structuredClone(base), proposalDigest: "not-a-sha" } as any;
  await assert.rejects(() => host.execute(PROPOSAL, malformed, PROPOSAL_ID, ctx()), /missing or malformed verdict proposal digest/);

  const noProposalId = structuredClone(base) as any;
  delete noProposalId.proposalId;
  await assert.rejects(() => host.execute(PROPOSAL, noProposalId, PROPOSAL_ID, ctx()), /not bound to a proposal id/);

  const staleProposal = structuredClone(base) as any;
  staleProposal.proposalId = "rec_01HZZ000000000000000000999";
  staleProposal.proposalDigest = computeVerdictDigest(PROPOSAL, staleProposal.resolved, staleProposal.proposalId, MISSION, staleProposal.grantId, staleProposal.isolationProfile);
  await assert.rejects(() => host.execute(PROPOSAL, staleProposal, PROPOSAL_ID, ctx()), /proposal id does not match/);

  const noMission = structuredClone(base) as any;
  delete noMission.missionId;
  noMission.proposalDigest = computeVerdictDigest(PROPOSAL, noMission.resolved, PROPOSAL_ID, undefined, noMission.grantId, noMission.isolationProfile);
  await assert.rejects(() => host.execute(PROPOSAL, noMission, PROPOSAL_ID, ctx()), /not bound to mission context/);

  const wrongMission = structuredClone(base) as any;
  wrongMission.missionId = "mis_01HZZ000000000000000000999";
  wrongMission.proposalDigest = computeVerdictDigest(PROPOSAL, wrongMission.resolved, PROPOSAL_ID, wrongMission.missionId, wrongMission.grantId, wrongMission.isolationProfile);
  await assert.rejects(() => host.execute(PROPOSAL, wrongMission, PROPOSAL_ID, ctx()), /mission id does not match/);

  // AC-11 adversarial checks: grantId, isolationProfile, missionless dispatch, malformed resolved
  const mutatedGrant = structuredClone(base) as any;
  mutatedGrant.grantId = "grt_ATTACKER_OTHER_GRANT";
  await assert.rejects(() => host.execute(PROPOSAL, mutatedGrant, PROPOSAL_ID, ctx()), /digest does not match proposal binding/);

  const mutatedIso = structuredClone(base) as any;
  mutatedIso.isolationProfile = "host";
  await assert.rejects(() => host.execute(PROPOSAL, mutatedIso, PROPOSAL_ID, ctx()), /digest does not match proposal binding/);

  const missingIso = structuredClone(base) as any;
  delete missingIso.isolationProfile;
  await assert.rejects(() => host.execute(PROPOSAL, missingIso, PROPOSAL_ID, ctx()), /missing or invalid verdict isolation profile/);

  const invalidIso = structuredClone(base) as any;
  invalidIso.isolationProfile = "unconfined";
  await assert.rejects(() => host.execute(PROPOSAL, invalidIso, PROPOSAL_ID, ctx()), /missing or invalid verdict isolation profile/);

  const conflictingCtxIso = structuredClone(base) as any;
  await assert.rejects(() => host.execute(PROPOSAL, conflictingCtxIso, PROPOSAL_ID, ctx({ isolationProfile: "host" })), /isolation profile does not match dispatch context/);

  const missionlessCtx = ctx();
  delete (missionlessCtx as any).missionId;
  await assert.rejects(() => host.execute(PROPOSAL, structuredClone(base), PROPOSAL_ID, missionlessCtx), /missing mission id required by verdict/);

  const scopedHost = new CapabilityHost({
    missionId: MISSION,
    capabilities: new Map([["fs", {
      manifest: {
        id: "fs", version: "1.0.0", purpose: "test", environments: ["local"],
        proposalKind: "fs", constraintsVocab: ["paths"], concurrency: "parallel",
        idempotent: true, riskClass: ["write"], provenance: { pack: "core", hash: ("0".repeat(64)) as Sha256Hex },
      },
      async run() { throw new Error("should not execute"); },
    }]]),
    timeoutFor: () => 5_000,
    append: () => { throw new Error("should not append"); },
    environment: () => noopEnv as unknown as DispatchContext["environment"],
  });
  await assert.rejects(() => scopedHost.execute(PROPOSAL, noMission, PROPOSAL_ID, missionlessCtx), /does not match host mission scope/);

  const malformedResolved = structuredClone(base) as any;
  malformedResolved.resolved.paths = [undefined];
  await assert.rejects(() => host.execute(PROPOSAL, malformedResolved, PROPOSAL_ID, ctx()), (e: any) => e instanceof VerdictMismatchError);

  assert.equal(ran.count, 0);
});
