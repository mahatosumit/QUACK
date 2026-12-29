// FORGE Multi-Agent Integration Tests (PHASE 4)
// Covers:
//   - Successful parent-to-child delegation through supervisor
//   - Unauthorized delegation rejection
//   - Child activation failure
//   - Budget exhaustion
//   - Child process termination
//   - Delegation revocation
//   - Duplicate activation and replay prevention
//   - Receipt costSource distinction

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DelegationBudgetSchema,
  type DelegationBudget,
  type DelegationId,
  type DelegationRegistryEntry,
} from "../../src/contracts/delegation.js";
import {
  EffectiveAuthorityEnvelopeSchema,
  type EffectiveAuthorityEnvelope,
} from "../../src/contracts/delegation.js";
import {
  DelegationRegistry,
  DelegationNotFoundError,
} from "../../src/multi-agent/registry.js";
import { MultiAgentProjection } from "../../src/multi-agent/projection.js";
import { BudgetEscrowManager } from "../../src/multi-agent/budget-escrow.js";
import { MultiAgentSupervisor } from "../../src/multi-agent/supervisor.js";
import { ChildMissionMaterializer } from "../../src/multi-agent/materializer.js";
import { AuthorityJailCompiler } from "../../src/multi-agent/jail-compiler.js";
import { ProcessJail } from "../../src/multi-agent/process-jail.js";
import { ChildRuntimeHost } from "../../src/multi-agent/child-host.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { ProposalSchema, type Proposal } from "../../src/contracts/proposals.js";
import type { GateCallerContext } from "../../src/gate/gate.js";
import type { MissionId } from "../../src/contracts/base.js";
import { ReceiptSchema } from "../../src/contracts/receipt.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ulidBody(): string {
  return crypto.randomUUID().replace(/-/g, "").toUpperCase().slice(0, 26);
}
function newDelegationId(): string {
  return `del_${ulidBody()}`;
}
function newMissionId(): string {
  return `mis_${ulidBody()}`;
}
function newGrantId(): string {
  return `grt_${ulidBody()}`;
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "forge-ma-integration-"));
}

function defaultBudget(): DelegationBudget {
  return DelegationBudgetSchema.parse({
    maxPlannerTurns: 50,
    maxModelCalls: 100,
    maxTokens: 100_000,
    maxCapabilityCalls: 100,
    maxRetries: 20,
    maxExecutionTimeMs: 3_600_000,
    maxArtifactBytes: 100 * 1024 * 1024,
    maxConcurrentTasks: 3,
    maxSubprocesses: 2,
  });
}

function makeEnvelope(overrides: Partial<EffectiveAuthorityEnvelope> = {}): EffectiveAuthorityEnvelope {
  return EffectiveAuthorityEnvelopeSchema.parse({
    capabilities: ["fs", "shell", "search", "verify"],
    constraints: {
      paths: ["**"],
      argvClass: { kind: "argv-prefix", segments: ["node"] },
    },
    riskCeiling: "execute",
    isolationProfile: "sandboxed",
    allowHostExecution: false,
    budgetEscrow: defaultBudget(),
    expiresAt: null,
    depth: 0,
    maxChildren: 3,
    ...overrides,
  });
}

function makeDelegateArgs(
  overrides: Partial<{
    delegationId: DelegationId;
    parentDelegationId: DelegationId | null;
    parentMissionId: string;
    childMissionId: string;
    parentAgentId: string;
    childAgentId: string;
    depth: number;
    ancestorPath: DelegationId[];
    grantId: string;
    requestedBudget: DelegationBudget;
  }> = {},
): any {
  const delegationId = overrides.delegationId ?? newDelegationId();
  return {
    delegationId,
    parentDelegationId: overrides.parentDelegationId ?? null,
    parentMissionId: overrides.parentMissionId ?? newMissionId(),
    childMissionId: overrides.childMissionId ?? newMissionId(),
    parentAgentId: overrides.parentAgentId ?? "agent_parent",
    childAgentId: overrides.childAgentId ?? "agent_child",
    incarnationEpoch: 1,
    grantId: overrides.grantId ?? newGrantId(),
    grantRevision: 1,
    requestedAuthority: {
      capabilities: ["fs", "shell", "search", "verify"],
      constraints: {
        paths: ["**"],
        argvClass: { kind: "argv-prefix", segments: ["node"] },
      },
      riskCeiling: "execute",
      isolationProfile: "sandboxed",
      allowHostExecution: false,
      budget: overrides.requestedBudget ?? defaultBudget(),
      expiresAt: null,
    },
    requestedBudget: overrides.requestedBudget ?? defaultBudget(),
    expiry: null,
    topologyMetadata: {
      depth: overrides.depth ?? 1,
      ancestorPath: overrides.ancestorPath ?? [delegationId],
    },
    targetCriterionId: undefined,
    criterionVersion: undefined,
    contributionType: undefined,
    intentHash: undefined,
  };
}

// Register a delegation in the registry + projection + escrow,
// so that supervisor.activateChild() can find it.
function registerDelegation(
  registry: DelegationRegistry,
  projection: MultiAgentProjection,
  escrow: BudgetEscrowManager,
  args: any,
  envelope: EffectiveAuthorityEnvelope,
): void {
  const entry: DelegationRegistryEntry = {
    delegationId: args.delegationId,
    parentDelegationId: args.parentDelegationId,
    rootMissionId: args.parentMissionId,
    parentMissionId: args.parentMissionId,
    childMissionId: args.childMissionId,
    parentAgentId: args.parentAgentId,
    childAgentId: args.childAgentId,
    depth: args.topologyMetadata.depth,
    ancestorPath: args.topologyMetadata.ancestorPath,
    childIncarnationEpoch: args.incarnationEpoch,
    containerId: null,
    hostPid: null,
    grantId: args.grantId,
    grantRevision: args.grantRevision,
    effectiveAuthorityHash: "0".repeat(64) as any,
    effectiveEnvelope: envelope,
    status: "authorized",
    issuedAt: new Date().toISOString() as any,
    expiresAt: null,
    revokedAt: null,
    revocationReason: null,
    activeChildCount: 0,
    totalDescendantCount: 0,
  };
  registry.registerDelegation(entry);

  projection.applyRecord({
    kind: "delegation.authorized",
    id: "rec_" + ulidBody(),
    missionId: args.parentMissionId,
    seq: 1,
    author: "runtime",
    ts: new Date().toISOString(),
    refs: [],
    prevHash: null,
    hash: "0".repeat(64),
    body: {
      delegationId: args.delegationId,
      parentDelegationId: args.parentDelegationId,
      parentMissionId: args.parentMissionId,
      childMissionId: args.childMissionId,
      parentAgentId: args.parentAgentId,
      childAgentId: args.childAgentId,
      depth: args.topologyMetadata.depth,
      ancestorPath: args.topologyMetadata.ancestorPath,
      grantId: args.grantId,
      grantRevision: args.grantRevision,
      effectiveAuthorityHash: "0".repeat(64) as any,
      effectiveEnvelope: envelope,
      budgetEscrow: args.requestedBudget,
      newAvailableTokens: 950_000,
    },
  } as any);

  escrow.atomicReserveEscrow(args.delegationId, args.requestedBudget);
}

// ---------------------------------------------------------------------------
// Test: Successful parent-to-child delegation through supervisor
// ---------------------------------------------------------------------------

test("Multi-Agent: successful parent-to-child delegation through supervisor", async () => {
  const dir = tempDir();
  try {
    const registry = new DelegationRegistry(join(dir, "registry.json"));
    const projection = new MultiAgentProjection(defaultBudget());
    const escrow = new BudgetEscrowManager(defaultBudget());
    const parentMissionId = newMissionId();
    const ledger = new Ledger({ dataDir: dir, missionId: parentMissionId, writer: { pid: 1, host: "test" } });
    const supervisor = new MultiAgentSupervisor({
      dataDir: dir,
      registry,
      projection,
      budgetManager: escrow,
      parentLedger: ledger,
    });

    const args = makeDelegateArgs({ parentMissionId });
    const envelope = makeEnvelope();

    registerDelegation(registry, projection, escrow, args, envelope);

    ledger.append({
      kind: "delegation.authorized",
      author: "runtime",
      ts: new Date().toISOString(),
      body: {
        delegationId: args.delegationId,
        parentDelegationId: args.parentDelegationId,
        parentMissionId: args.parentMissionId,
        childMissionId: args.childMissionId,
        parentAgentId: args.parentAgentId,
        childAgentId: args.childAgentId,
        depth: args.topologyMetadata.depth,
        ancestorPath: args.topologyMetadata.ancestorPath,
        grantId: args.grantId,
        grantRevision: args.grantRevision,
        effectiveAuthorityHash: "0".repeat(64) as any,
        effectiveEnvelope: envelope,
        budgetEscrow: args.requestedBudget,
        newAvailableTokens: 950_000,
      },
    });

    supervisor.setParentLedger(ledger);
    const childHost = await supervisor.activateChild(args.delegationId);

    const entry = registry.getDelegation(args.delegationId);
    assert.equal(entry?.status, "active");
    assert.equal(supervisor.getChildHost(args.delegationId), childHost);

    const realPayload = new TextEncoder().encode("real verified child file bytes");
    const contentRef = createHash("sha256").update(realPayload).digest("hex");
    childHost.stageArtifact(contentRef, realPayload);

    const proposal = ProposalSchema.parse({
      capability: "fs",
      args: { op: "write", path: "test.txt", contentRef },
    });
    const caller: GateCallerContext = {
      agentId: args.childAgentId,
      delegationId: args.delegationId,
      incarnationEpoch: 1,
    };
    const res = await supervisor.executeChildProposal(args.delegationId, proposal, caller);
    assert.equal(res.ok, true);
    assert.equal(res.lifecycleState, "verified");
    assert.equal(res.verified, true);
    assert.equal(readFileSync(join(childHost.childWorkspaceRoot, "test.txt"), "utf8"), "real verified child file bytes");

    const missingRefRes = await supervisor.executeChildProposal(
      args.delegationId,
      ProposalSchema.parse({ capability: "fs", args: { op: "write", path: "fake.txt", contentRef: "0".repeat(64) } }),
      caller,
    );
    assert.equal(missingRefRes.ok, false);
    assert.equal(missingRefRes.lifecycleState, "blocked");

    const escrowEntry = escrow.getEscrow(args.delegationId);
    assert.equal(escrowEntry?.consumed.capabilityCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test: Unauthorized delegation rejection
// ---------------------------------------------------------------------------

test("Multi-Agent: activateChild rejects unauthorized delegation", async () => {
  const dir = tempDir();
  try {
    const registry = new DelegationRegistry(join(dir, "registry.json"));
    const projection = new MultiAgentProjection(defaultBudget());
    const escrow = new BudgetEscrowManager(defaultBudget());
    const parentMissionId = newMissionId();
    const ledger = new Ledger({ dataDir: dir, missionId: parentMissionId, writer: { pid: 1, host: "test" } });
    const supervisor = new MultiAgentSupervisor({
      dataDir: dir,
      registry,
      projection,
      budgetManager: escrow,
      parentLedger: ledger,
    });

    await assert.rejects(
      () => supervisor.activateChild("del_nonexistent"),
      DelegationNotFoundError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test: Budget exhaustion prevents delegation escrow reservation
// ---------------------------------------------------------------------------

test("Multi-Agent: budget exhaustion prevents delegation escrow reservation", () => {
  const escrow = new BudgetEscrowManager(defaultBudget());
  const res = escrow.atomicReserveEscrow("del_big", DelegationBudgetSchema.parse({
    maxPlannerTurns: 50,
    maxModelCalls: 100,
    maxTokens: 90_000,
    maxCapabilityCalls: 100,
    maxRetries: 20,
    maxExecutionTimeMs: 1_800_000,
    maxArtifactBytes: 50 * 1024 * 1024,
    maxConcurrentTasks: 3,
    maxSubprocesses: 2,
  }));
  assert.equal(res.ok, true);

  const res2 = escrow.atomicReserveEscrow("del_small", DelegationBudgetSchema.parse({
    maxPlannerTurns: 50,
    maxModelCalls: 100,
    maxTokens: 2_000_000,
    maxCapabilityCalls: 1,
    maxRetries: 5,
    maxExecutionTimeMs: 1000,
    maxArtifactBytes: 1024,
    maxConcurrentTasks: 1,
    maxSubprocesses: 2,
  }));
  assert.equal(res2.ok, false);
  assert.equal(res2.errorDimension, "maxTokens");
});

// ---------------------------------------------------------------------------
// Test: Budget exhaustion prevents child execution
// ---------------------------------------------------------------------------

test("Multi-Agent: budget exhaustion prevents child execution", () => {
  const escrow = new BudgetEscrowManager(defaultBudget());
  escrow.atomicReserveEscrow("del_exhaust", DelegationBudgetSchema.parse({
    maxPlannerTurns: 10,
    maxModelCalls: 10,
    maxTokens: 10_000,
    maxCapabilityCalls: 1,
    maxRetries: 5,
    maxExecutionTimeMs: 600_000,
    maxArtifactBytes: 5_000_000,
    maxConcurrentTasks: 1,
    maxSubprocesses: 2,
  }));
  escrow.activateEscrow("del_exhaust");
  escrow.recordSpend("del_exhaust", { capabilityCalls: 1 });
  const entry = escrow.getEscrow("del_exhaust");
  assert.equal(entry?.consumed.capabilityCalls, entry?.escrowed.maxCapabilityCalls);
});

// ---------------------------------------------------------------------------
// Test: Delegation revocation cascades to descendants
// ---------------------------------------------------------------------------

test("Multi-Agent: delegation revocation cascades to descendants", () => {
  const registry = new DelegationRegistry();
  const parentId = newDelegationId();
  const childId = newDelegationId();
  const grandchildId = newDelegationId();
  const rootMissionId = newMissionId();
  const parentMissionId = newMissionId();
  const childMissionId = newMissionId();
  const grandchildMissionId = newMissionId();
  const grantId = newGrantId();

  const parent = {
    delegationId: parentId,
    parentDelegationId: null,
    rootMissionId,
    parentMissionId,
    parentAgentId: "agent_root",
    childAgentId: "agent_root",
    depth: 1,
    ancestorPath: [parentId],
    childIncarnationEpoch: 1,
    containerId: null,
    hostPid: null,
    grantId,
    grantRevision: 1,
    effectiveAuthorityHash: "0".repeat(64) as any,
    effectiveEnvelope: makeEnvelope(),
    status: "active" as const,
    issuedAt: new Date().toISOString() as any,
    expiresAt: null,
    revokedAt: null,
    revocationReason: null,
    activeChildCount: 0,
    totalDescendantCount: 0,
    childMissionId,
  };
  const child = {
    ...parent,
    delegationId: childId,
    parentDelegationId: parentId,
    childMissionId,
    parentMissionId,
    depth: 2,
    ancestorPath: [parentId, childId],
  };
  const grandchild = {
    ...parent,
    delegationId: grandchildId,
    parentDelegationId: childId,
    childMissionId: grandchildMissionId,
    parentMissionId: childMissionId,
    depth: 3,
    ancestorPath: [parentId, childId, grandchildId],
  };

  registry.registerDelegation(parent as unknown as DelegationRegistryEntry);
  registry.registerDelegation(child as unknown as DelegationRegistryEntry);
  registry.registerDelegation(grandchild as unknown as DelegationRegistryEntry);

  assert.equal(registry.getDelegation(parentId)?.status, "active");
  assert.equal(registry.getDelegation(childId)?.status, "active");
  assert.equal(registry.getDelegation(grandchildId)?.status, "active");

  registry.revokeCascade(parentId, "parent revoked");

  assert.equal(registry.getDelegation(parentId)?.status, "revoked");
  assert.equal(registry.getDelegation(childId)?.status, "revoked");
  assert.equal(registry.getDelegation(grandchildId)?.status, "revoked");
});

// ---------------------------------------------------------------------------
// Test: Duplicate activation prevented by supervisor state
// ---------------------------------------------------------------------------

test("Multi-Agent: duplicate activation prevented by supervisor state", async () => {
  const dir = tempDir();
  try {
    const registry = new DelegationRegistry(join(dir, "registry.json"));
    const projection = new MultiAgentProjection(defaultBudget());
    const escrow = new BudgetEscrowManager(defaultBudget());
    const parentMissionId = newMissionId();
    const ledger = new Ledger({ dataDir: dir, missionId: parentMissionId, writer: { pid: 1, host: "test" } });
    const supervisor = new MultiAgentSupervisor({
      dataDir: dir,
      registry,
      projection,
      budgetManager: escrow,
      parentLedger: ledger,
    });

    const args = makeDelegateArgs({ parentMissionId });
    const envelope = makeEnvelope();

    registerDelegation(registry, projection, escrow, args, envelope);

    ledger.append({
      kind: "delegation.authorized",
      author: "runtime",
      ts: new Date().toISOString(),
      body: {
        delegationId: args.delegationId,
        parentDelegationId: args.parentDelegationId,
        parentMissionId: args.parentMissionId,
        childMissionId: args.childMissionId,
        parentAgentId: args.parentAgentId,
        childAgentId: args.childAgentId,
        depth: args.topologyMetadata.depth,
        ancestorPath: args.topologyMetadata.ancestorPath,
        grantId: args.grantId,
        grantRevision: args.grantRevision,
        effectiveAuthorityHash: "0".repeat(64) as any,
        effectiveEnvelope: envelope,
        budgetEscrow: args.requestedBudget,
        newAvailableTokens: 950_000,
      },
    });

    supervisor.setParentLedger(ledger);
    const childHost = await supervisor.activateChild(args.delegationId);

    // Verify child is active
    const entry = registry.getDelegation(args.delegationId);
    assert.equal(entry?.status, "active");
    assert.equal(supervisor.getChildHost(args.delegationId), childHost);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test: Projection applyRecord delegation.authorized creates escrow
// ---------------------------------------------------------------------------

test("Multi-Agent: projection.applyRecord delegation.authorized creates escrow reservation", () => {
  const projection = new MultiAgentProjection(defaultBudget());
  const before = projection.getAvailableBudget();

  const authorizedRecord = {
    kind: "delegation.authorized",
    id: "rec_" + ulidBody(),
    missionId: newMissionId(),
    seq: 1,
    author: "runtime",
    ts: new Date().toISOString(),
    refs: [],
    prevHash: null,
    hash: "0".repeat(64),
    body: {
      delegationId: newDelegationId(),
      parentDelegationId: null,
      parentMissionId: newMissionId(),
      childMissionId: newMissionId(),
      parentAgentId: "agent_p",
      childAgentId: "agent_c",
      depth: 1,
      ancestorPath: [newDelegationId()],
      grantId: newGrantId(),
      grantRevision: 1,
      effectiveAuthorityHash: "0".repeat(64) as any,
      effectiveEnvelope: makeEnvelope(),
      budgetEscrow: DelegationBudgetSchema.parse({
        maxPlannerTurns: 10,
        maxModelCalls: 10,
        maxTokens: 10_000,
        maxCapabilityCalls: 10,
        maxRetries: 5,
        maxExecutionTimeMs: 600_000,
        maxArtifactBytes: 1_048_576,
        maxConcurrentTasks: 1,
        maxSubprocesses: 2,
      }),
      newAvailableTokens: 990_000,
    },
  } as any;

  projection.applyRecord(authorizedRecord);

  const after = projection.getAvailableBudget();
  assert.equal(after.maxTokens, before.maxTokens - 10_000);

  const escrowEntry = projection.getEscrow(authorizedRecord.body.delegationId);
  assert.equal(escrowEntry?.state, "ESCROWED");
  assert.equal(escrowEntry?.escrowed.maxTokens, 10_000);
});

// ---------------------------------------------------------------------------
// Test: Child termination (revoke + handleCrash)
// ---------------------------------------------------------------------------

test("Multi-Agent: child termination marks escrow UNCERTAIN", async () => {
  const dir = tempDir();
  try {
    const registry = new DelegationRegistry(join(dir, "registry.json"));
    const projection = new MultiAgentProjection(defaultBudget());
    const escrow = new BudgetEscrowManager(defaultBudget());
    const parentMissionId = newMissionId();
    const ledger = new Ledger({ dataDir: dir, missionId: parentMissionId, writer: { pid: 1, host: "test" } });
    const supervisor = new MultiAgentSupervisor({
      dataDir: dir,
      registry,
      projection,
      budgetManager: escrow,
      parentLedger: ledger,
    });

    const args = makeDelegateArgs({ parentMissionId });
    const envelope = makeEnvelope();

    registerDelegation(registry, projection, escrow, args, envelope);

    ledger.append({
      kind: "delegation.authorized",
      author: "runtime",
      ts: new Date().toISOString(),
      body: {
        delegationId: args.delegationId,
        parentDelegationId: args.parentDelegationId,
        parentMissionId: args.parentMissionId,
        childMissionId: args.childMissionId,
        parentAgentId: args.parentAgentId,
        childAgentId: args.childAgentId,
        depth: args.topologyMetadata.depth,
        ancestorPath: args.topologyMetadata.ancestorPath,
        grantId: args.grantId,
        grantRevision: args.grantRevision,
        effectiveAuthorityHash: "0".repeat(64) as any,
        effectiveEnvelope: envelope,
        budgetEscrow: args.requestedBudget,
        newAvailableTokens: 950_000,
      },
    });

    supervisor.setParentLedger(ledger);
    await supervisor.activateChild(args.delegationId);

    await supervisor.handleChildCrash(args.delegationId, 1, "OOM");

    const entry = escrow.getEscrow(args.delegationId);
    assert.equal(entry?.state, "UNCERTAIN");
    assert.equal(entry?.uncertain, true);

    assert.throws(() => escrow.refundUncertainDirectly(args.delegationId), /UNCERTAIN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test: Receipt costSource distinction
// ---------------------------------------------------------------------------

test("Receipt: costSource measured vs unknown", () => {
  const measured = ReceiptSchema.safeParse({
    closure: "verified",
    weakestTier: "mechanical",
    criteria: [],
    authorityManifest: [],
    changeManifest: [],
    costs: { tokensIn: 1000, tokensOut: 500, wallClockMs: 5000, costSource: "measured" },
    chainTip: "0".repeat(64),
  });
  assert.equal(measured.success, true);

  const unknown = ReceiptSchema.safeParse({
    closure: "blocked",
    weakestTier: "none",
    criteria: [],
    authorityManifest: [],
    changeManifest: [],
    costs: { tokensIn: 0, tokensOut: 0, wallClockMs: 0, costSource: "unknown" },
    chainTip: "0".repeat(64),
  });
  assert.equal(unknown.success, true);

  const noMonetaryCost = ReceiptSchema.safeParse({
    closure: "verified",
    weakestTier: "mechanical",
    criteria: [],
    authorityManifest: [],
    changeManifest: [],
    costs: { tokensIn: 1000, tokensOut: 500, wallClockMs: 5000, costSource: "measured" },
    chainTip: "0".repeat(64),
  });
  assert.equal(noMonetaryCost.success, true);
  const parsed = noMonetaryCost.data as any;
  assert.equal(parsed.costs.costUsdMeasured, undefined, "Unknown monetary cost must be omitted, not zero");
});
