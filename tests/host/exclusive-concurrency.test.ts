import type { WorkspacePath, Sha256Hex, Argv, GrantId, MissionId } from "../../src/contracts/index.js";
// F-04 regression: exclusive capability serialization uses an async waiter
// queue (no busy-wait), is race-free under concurrent dispatch, supports
// cancellation while queued, and always releases on failure.
import test from "node:test";
import assert from "node:assert/strict";
import { CapabilityHost, VerdictMismatchError } from "../../src/capability-host/host.js";
import type { CapabilityImpl, DispatchContext } from "../../src/capability-host/types.js";
import type { ForgeRecord, Proposal } from "../../src/contracts/index.js";

const noopEnv = {
  identity: { type: "local" as const, hostFingerprint: "a".repeat(64) as any },
  exec: async () => ({ exit: 0, signal: null, outputHandle: "h", durationMs: 1 }),
  output: () => ({ bytes: new Uint8Array(), truncated: false }),
  readFile: () => new Uint8Array(),
  putFile: () => ({ afterHash: "a".repeat(64) }),
  realpath: (p: string) => p,
  mkdir: () => {},
};

function makeHost(impl: CapabilityImpl, events: ForgeRecord[] = []): CapabilityHost {
  return new CapabilityHost({
    capabilities: new Map([[impl.manifest.id, impl]]),
    timeoutFor: () => 5_000,
    append: (input) => {
      const rec = { id: `rec_${events.length}`, seq: events.length + 1, ...input } as unknown as ForgeRecord;
      events.push(rec);
      return rec;
    },
    environment: () => noopEnv as unknown as DispatchContext["environment"],
  });
}

const ctx = (extra: Partial<DispatchContext> = {}): DispatchContext => ({
  workspaceRoot: ".",
  environment: noopEnv as unknown as DispatchContext["environment"],
  environmentKind: "local",
  secrets: new Map(),
  capture: () => "c".repeat(64),
  artifactBytes: () => new Uint8Array(),
  criterionResolver: () => null,
  signal: new AbortController().signal,
  ...extra,

      urlAuthority: () => false,});

const shellProposal: Proposal = { capability: "shell", args: { argv: ["npm", "test"], cwd: (".") as WorkspacePath } };
const shellManifest: CapabilityImpl["manifest"] = {
  id: "shell", version: "1.0.0", purpose: "t", environments: ["local" as const],
  proposalKind: "shell" as const, constraintsVocab: ["argvClass"], concurrency: "exclusive" as const,
  idempotent: false, riskClass: ["execute"], provenance: { pack: "core", hash: ("0".repeat(64)) as Sha256Hex },
};

function verdictFor(proposalId: string, proposal: Proposal = shellProposal) {
  return {
    type: "allow" as const,
    grantId: "grt_01HZZ000000000000000000000",
    isolationProfile: "sandboxed" as const,
    proposalId,
    proposalDigest: "0".repeat(64),
    resolved: { capability: proposal.capability, args: proposal.args, paths: [], hosts: [], argv: (proposal as any).args.argv ?? [] },
  };
}

// The host validates the digest; for this concurrency test we compute a real
// digest through the gate, avoiding a hand-maintained hash.
import { evaluateProposal } from "../../src/gate/gate.js";
function realVerdict(proposalId: string, proposal: Proposal = shellProposal) {
  const v = evaluateProposal(proposal, { rationale: "t", citations: [] }, {
    grants: [{
      id: "grt_01HZZ000000000000000000000" as GrantId,
      missionId: "mis_01HZZ000000000000000000000" as MissionId,
      capability: "shell",
      constraints: { argvClass: { kind: "argv-prefix", segments: ["npm", "test"] } },
      expiresAt: null,
      issuer: "envelope",
      parentGrantId: null,
    }],
    proposalId,
  });
  assert.equal(v.type, "allow");
  return v as any;
}

test("F-04: 12 concurrent exclusive dispatches never overlap", async () => {
  let active = 0;
  let maxActive = 0;
  const impl: CapabilityImpl = {
    manifest: shellManifest,
    async run() {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return { observationKind: "observation.shell", observation: {} };
    },
  };
  const host = makeHost(impl);
  await Promise.all(Array.from({ length: 12 }, (_, i) => {
    const id = `rec_${i}`;
    return host.execute(shellProposal, realVerdict(id), id, ctx());
  }));
  assert.equal(maxActive, 1);
  assert.equal(active, 0);
});

test("F-04: parallel dispatch waits while an exclusive dispatch is active", async () => {
  let releaseExclusive!: () => void;
  let signalStarted!: () => void;
  const exclusiveStarted = new Promise<void>((r) => { signalStarted = r; });
  const hostImpl: CapabilityImpl = {
    manifest: shellManifest,
    async run() {
      signalStarted();
      await new Promise<void>((res) => { releaseExclusive = res; });
      return { observationKind: "observation.shell", observation: {} };
    },
  };
  let parallelRan = false;
  const fsImpl: CapabilityImpl = {
    manifest: {
      id: "fs", version: "1.0.0", purpose: "t", environments: ["local"],
      proposalKind: "fs", constraintsVocab: ["paths"], concurrency: "parallel",
      idempotent: true, riskClass: ["write"], provenance: { pack: "core", hash: ("0".repeat(64)) as Sha256Hex },
    },
    async run() {
      parallelRan = true;
      return { observationKind: "observation.fs", observation: {} };
    },
  };
  const host = new CapabilityHost({
    capabilities: new Map([["shell", hostImpl], ["fs", fsImpl]]),
    timeoutFor: () => 5_000,
    append: (input) => ({ id: "rec", seq: 1, ...input } as unknown as ForgeRecord),
    environment: () => noopEnv as unknown as DispatchContext["environment"],
  });
  const exP = host.execute(shellProposal, realVerdict("rec_ex"), "rec_ex", ctx());
  await exclusiveStarted;
  const fsProposal: Proposal = { capability: "fs", args: { op: "write", path: ("src/x.ts") as WorkspacePath, contentRef: ("a".repeat(64)) as Sha256Hex } };
  const parP = host.execute(fsProposal, realVerdict2("rec_par", fsProposal), "rec_par", ctx());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(parallelRan, false, "parallel work must not run alongside an exclusive dispatch");
  releaseExclusive();
  await Promise.all([exP, parP]);
  assert.equal(parallelRan, true);
});

import { computeVerdictDigest } from "../../src/gate/gate.js";
function realVerdict2(proposalId: string, proposal: Proposal) {
  const resolved = { capability: proposal.capability, args: proposal.args, paths: [], hosts: [], argv: [] } as any;
  const grantId = "grt_01HZZ000000000000000000000";
  return {
    type: "allow" as const,
    grantId,
    isolationProfile: "sandboxed" as const,
    proposalId,
    resolved,
    proposalDigest: computeVerdictDigest(proposal, resolved, proposalId, undefined, grantId, "sandboxed"),
  };
}

test("F-04: queued exclusive dispatch can be aborted without executing and does not block the queue", async () => {
  let releaseFirst!: () => void;
  let runs = 0;
  const impl: CapabilityImpl = {
    manifest: shellManifest,
    async run() {
      runs++;
      if (runs === 1) await new Promise<void>((r) => { releaseFirst = r; });
      return { observationKind: "observation.shell", observation: {} };
    },
  };
  const host = makeHost(impl);
  const first = host.execute(shellProposal, realVerdict("rec_1"), "rec_1", ctx());
  await new Promise((r) => setTimeout(r, 10));
  const ctrl = new AbortController();
  const second = host.execute(shellProposal, realVerdict("rec_2"), "rec_2", ctx({ signal: ctrl.signal }));
  ctrl.abort();
  await assert.rejects(() => second, (e: any) => {
    assert.ok(e instanceof VerdictMismatchError);
    assert.match(e.message, /aborted/);
    return true;
  });
  const third = host.execute(shellProposal, realVerdict("rec_3"), "rec_3", ctx());
  releaseFirst();
  await Promise.all([first, third]);
  assert.equal(runs, 2, "aborted waiter must never execute; the next waiter must proceed");
});

test("F-04: a failing exclusive dispatch releases the slot deterministically", async () => {
  let runs = 0;
  const impl: CapabilityImpl = {
    manifest: shellManifest,
    async run() {
      runs++;
      if (runs === 1) throw new Error("boom");
      return { observationKind: "observation.shell", observation: {} };
    },
  };
  const host = makeHost(impl);
  await assert.rejects(() => host.execute(shellProposal, realVerdict("rec_a"), "rec_a", ctx()), /boom/);
  await host.execute(shellProposal, realVerdict("rec_b"), "rec_b", ctx());
  assert.equal(runs, 2);
});

test("D3 / F-04: two CapabilityHost instances sharing the same workspace serialize exclusive dispatches", async () => {
  let active = 0;
  let maxActive = 0;
  const impl: CapabilityImpl = {
    manifest: shellManifest,
    async run() {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 40));
      active--;
      return { observationKind: "observation.shell", observation: {} };
    },
  };
  const hostA = makeHost(impl);
  const hostB = makeHost(impl);
  await Promise.all([
    hostA.execute(shellProposal, realVerdict("rec_s1"), "rec_s1", ctx({ workspaceRoot: "." })),
    hostB.execute(shellProposal, realVerdict("rec_s2"), "rec_s2", ctx({ workspaceRoot: "./" })),
  ]);
  assert.equal(maxActive, 1, "two hosts sharing one workspace must never run exclusive capabilities concurrently");

  // Two distinct workspaces must still run concurrently
  let distinctActive = 0;
  let distinctMax = 0;
  const distinctImpl: CapabilityImpl = {
    manifest: shellManifest,
    async run() {
      distinctActive++;
      distinctMax = Math.max(distinctMax, distinctActive);
      await new Promise((r) => setTimeout(r, 40));
      distinctActive--;
      return { observationKind: "observation.shell", observation: {} };
    },
  };
  const host1 = makeHost(distinctImpl);
  const host2 = makeHost(distinctImpl);
  await Promise.all([
    host1.execute(shellProposal, realVerdict("rec_d1"), "rec_d1", ctx({ workspaceRoot: "D:\\nonexistent-ws-one" })),
    host2.execute(shellProposal, realVerdict("rec_d2"), "rec_d2", ctx({ workspaceRoot: "D:\\nonexistent-ws-two" })),
  ]);
  assert.equal(distinctMax, 2, "distinct workspaces must execute concurrently");
});
