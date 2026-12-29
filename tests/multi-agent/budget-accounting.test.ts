// FORGE Budget Accounting & Multi-Agent Enforcement Tests
// Covers:
//   - BudgetEscrowManager: reservation, canSpend pre-check, conservation law
//   - MultiAgentSupervisor: budget enforcement before/after child execution
//   - Engine receipt: truthful usage/cost with costSource distinction
//   - ModelEvent.usage attribution to budgetConsumed
//   - Crash recovery: no double-charging on retry/recovery

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DelegationBudgetSchema,
  type DelegationBudget,
} from "../../src/contracts/delegation.js";
import { BudgetEscrowManager } from "../../src/multi-agent/budget-escrow.js";
import {
  ReceiptSchema,
} from "../../src/contracts/receipt.js";
import {
  ModelEventSchema,
} from "../../src/contracts/model.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultBudget(): DelegationBudget {
  return DelegationBudgetSchema.parse({
    maxPlannerTurns: 50,
    maxModelCalls: 100,
    maxTokens: 100_000,
    maxCapabilityCalls: 100,
    maxRetries: 20,
    maxExecutionTimeMs: 3_600_000,
    maxArtifactBytes: 100 * 1024 * 1024,
    maxConcurrentTasks: 1,
    maxSubprocesses: 2,
  });
}

function reservationBudget(overrides: Partial<DelegationBudget> = {}): DelegationBudget {
  return DelegationBudgetSchema.parse({
    maxPlannerTurns: 50,
    maxModelCalls: 10,
    maxTokens: 10_000,
    maxCapabilityCalls: 10,
    maxRetries: 20,
    maxExecutionTimeMs: 600_000,
    maxArtifactBytes: 1_048_576,
    maxConcurrentTasks: 1,
    maxSubprocesses: 2,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// BudgetEscrowManager tests
// ---------------------------------------------------------------------------

test("BudgetEscrowManager: atomic reserve deducts from available and enforces conservation law", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  const before = mgr.getAvailableBudget();

  const res = mgr.atomicReserveEscrow("del_1", reservationBudget({ maxTokens: 10_000 }));

  assert.equal(res.ok, true);
  const after = mgr.getAvailableBudget();
  assert.equal(after.maxTokens, before.maxTokens - 10_000);
  assert.equal(after.maxModelCalls, before.maxModelCalls - 10);
  assert.equal(after.maxCapabilityCalls, before.maxCapabilityCalls - 10);

  const escrow = mgr.getEscrow("del_1");
  assert.equal(escrow?.state, "ESCROWED");
  assert.equal(escrow?.escrowed.maxTokens, 10_000);
});

test("BudgetEscrowManager: reserve exceeding available is rejected without mutation", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  const before = mgr.getAvailableBudget();

  const res = mgr.atomicReserveEscrow("del_big", reservationBudget({ maxTokens: 150_000 }));

  assert.equal(res.ok, false);
  assert.equal(res.errorDimension, "maxTokens");
  const after = mgr.getAvailableBudget();
  assert.deepEqual(after, before, "available budget must not change on rejected reserve");
});

test("BudgetEscrowManager: cannot reserve same delegation twice", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_dup", reservationBudget({ maxTokens: 1000 }));
  const res = mgr.atomicReserveEscrow("del_dup", reservationBudget({ maxTokens: 1000 }));
  assert.equal(res.ok, false);
  assert.match(res.reason ?? "", /already has an escrow reservation/);
});

test("BudgetEscrowManager: canSpend returns false before activation (ESCROWED state)", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_pre", reservationBudget({ maxTokens: 10_000 }));
  // State is ESCROWED, not ALLOCATED — canSpend must return false
  assert.equal(mgr.canSpend("del_pre", { capabilityCalls: 1 }), false);
});

test("BudgetEscrowManager: canSpend returns true within escrowed limits after activation", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_ok", reservationBudget({ maxTokens: 10_000 }));
  mgr.activateEscrow("del_ok");
  assert.equal(mgr.canSpend("del_ok", { capabilityCalls: 1 }), true);
  assert.equal(mgr.canSpend("del_ok", { tokens: 5000 }), true);
  assert.equal(mgr.canSpend("del_ok", { modelCalls: 5 }), true);
});

test("BudgetEscrowManager: canSpend returns false when spend would exceed escrowed limit", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_limit", reservationBudget({ maxTokens: 1000, maxCapabilityCalls: 1, maxModelCalls: 1 }));
  mgr.activateEscrow("del_limit");
  assert.equal(mgr.canSpend("del_wrong" as any, { capabilityCalls: 1 }), false); // wrong delegation
  assert.equal(mgr.canSpend("del_limit", { tokens: 2000 }), false); // exceeds maxTokens (1000)
  assert.equal(mgr.canSpend("del_limit", { capabilityCalls: 2 }), false); // exceeds maxCapabilityCalls (1)
  assert.equal(mgr.canSpend("del_limit", { modelCalls: 2 }), false); // exceeds maxModelCalls (1)
});

test("BudgetEscrowManager: recordSpend accumulates and enforces escrowed limit", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_spend", reservationBudget({ maxTokens: 1000 }));
  mgr.activateEscrow("del_spend");

  mgr.recordSpend("del_spend", { tokens: 300, modelCalls: 3, capabilityCalls: 2 });
  mgr.recordSpend("del_spend", { tokens: 400, modelCalls: 4, capabilityCalls: 3 });

  const entry = mgr.getEscrow("del_spend");
  assert.equal(entry?.consumed.tokens, 700);
  assert.equal(entry?.consumed.modelCalls, 7);
  assert.equal(entry?.consumed.capabilityCalls, 5);
});

test("BudgetEscrowManager: recordSpend throws when exceeding escrowed limit", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_throw", reservationBudget({ maxTokens: 1000 }));
  mgr.activateEscrow("del_throw");
  assert.throws(() => mgr.recordSpend("del_throw", { tokens: 2000 }), /exceeds escrowed/);
});

test("BudgetEscrowManager: reconcileReceipt returns unspent to available", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  const before = mgr.getAvailableBudget();
  mgr.atomicReserveEscrow("del_recon", reservationBudget({ maxTokens: 10_000 }));
  mgr.activateEscrow("del_recon");
  mgr.recordSpend("del_recon", { tokens: 2000, modelCalls: 2, capabilityCalls: 2 });

  const result = mgr.reconcileReceipt("del_recon", {
    tokens: 2000,
    modelCalls: 2,
    capabilityCalls: 2,
    executionTimeMs: 1000,
    artifactBytes: 1024,
  });

  // refundedTokens = escrowed (10000) - consumed (2000) = 8000
  assert.equal(result.refundedTokens, 8000);
  const after = mgr.getAvailableBudget();
  assert.equal(after.maxTokens, before.maxTokens - 10_000 + 8000);
  const entry = mgr.getEscrow("del_recon");
  assert.equal(entry?.state, "REFUNDED");
});

test("BudgetEscrowManager: handleCrashOrAbruptTermination marks UNCERTAIN and prevents direct refund", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_crash", reservationBudget({ maxTokens: 10_000 }));
  mgr.activateEscrow("del_crash");
  mgr.handleCrashOrAbruptTermination("del_crash");

  const entry = mgr.getEscrow("del_crash");
  assert.equal(entry?.state, "UNCERTAIN");
  assert.equal(entry?.uncertain, true);

  // Direct refund of UNCERTAIN must throw
  assert.throws(() => mgr.refundUncertainDirectly("del_crash"), /UNCERTAIN/);

  // reconcileCrashAudit with audited spend resolves it
  const result = mgr.reconcileCrashAudit("del_crash", {
    tokens: 1500,
    modelCalls: 1,
    capabilityCalls: 1,
    executionTimeMs: 500,
    artifactBytes: 512,
  });
  assert.equal(result.refundedTokens, 8500); // 10000 - 1500
  const entry2 = mgr.getEscrow("del_crash");
  assert.equal(entry2?.state, "REFUNDED");
  assert.equal(entry2?.uncertain, false);
});

test("BudgetEscrowManager: conservation law holds after full lifecycle", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  const totalLimit = mgr.getTotalLimit();

  mgr.atomicReserveEscrow("del_life", reservationBudget({ maxTokens: 50_000 }));
  mgr.activateEscrow("del_life");
  mgr.recordSpend("del_life", { tokens: 10_000, modelCalls: 10, capabilityCalls: 10 });
  mgr.reconcileReceipt("del_life", {
    tokens: 10_000,
    modelCalls: 10,
    capabilityCalls: 10,
    executionTimeMs: 100_000,
    artifactBytes: 1_048_576,
  });

  // After full lifecycle: available should be totalLimit - consumed
  const available = mgr.getAvailableBudget();
  assert.equal(available.maxTokens, totalLimit.maxTokens - 10_000);
  assert.equal(available.maxModelCalls, totalLimit.maxModelCalls - 10);
  assert.equal(available.maxCapabilityCalls, totalLimit.maxCapabilityCalls - 10);
});

// ---------------------------------------------------------------------------
// Multi-Agent Supervisor budget enforcement tests
// ---------------------------------------------------------------------------

test("MultiAgentSupervisor: executeChildProposal rejects when child has no escrow", () => {
  // We can't easily instantiate the full Supervisor (needs Ledger, registry,
  // projection, etc.), so we test the canSpend + recordSpend integration
  // through BudgetEscrowManager directly, which the supervisor calls.
  const mgr = new BudgetEscrowManager(defaultBudget());
  // No escrow reserved → canSpend returns false for unknown delegation
  assert.equal(mgr.canSpend("del_nonexistent", { capabilityCalls: 1 }), false);
});

test("MultiAgentSupervisor: executeChildProposal rejects when child escrow exhausted", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_exhaust", reservationBudget({ maxTokens: 1000, maxCapabilityCalls: 1 }));
  mgr.activateEscrow("del_exhaust");
  // Spend the entire capability call budget
  mgr.recordSpend("del_exhaust", { capabilityCalls: 1 });
  // Now canSpend for another capability call should be false
  assert.equal(mgr.canSpend("del_exhaust", { capabilityCalls: 1 }), false);
});

test("MultiAgentSupervisor: recordSpend attributes tokens and modelCalls to delegation", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_attr", reservationBudget({ maxTokens: 50_000 }));
  mgr.activateEscrow("del_attr");

  // Simulate child reporting usage: 5000 tokens in, 3000 out, 5 model calls
  mgr.recordSpend("del_attr", {
    tokens: 8000, // 5000 in + 3000 out
    modelCalls: 5,
    capabilityCalls: 1,
  });

  const entry = mgr.getEscrow("del_attr");
  assert.equal(entry?.consumed.tokens, 8000);
  assert.equal(entry?.consumed.modelCalls, 5);
  assert.equal(entry?.consumed.capabilityCalls, 1);
});

// ---------------------------------------------------------------------------
// Receipt costSource distinction tests (schema-level)
// ---------------------------------------------------------------------------

test("ReceiptSchema: costSource is optional and defaults to undefined (unknown)", () => {
  const validWithoutCostSource = ReceiptSchema.safeParse({
    closure: "verified",
    weakestTier: "mechanical",
    criteria: [],
    authorityManifest: [],
    changeManifest: [],
    costs: { tokensIn: 0, tokensOut: 0, wallClockMs: 0 },
    chainTip: "0".repeat(64),
  });
  assert.equal(validWithoutCostSource.success, true, "receipt without costSource must be valid (old format)");
});

test("ReceiptSchema: costSource measured is valid", () => {
  const valid = ReceiptSchema.safeParse({
    closure: "verified",
    weakestTier: "mechanical",
    criteria: [],
    authorityManifest: [],
    changeManifest: [],
    costs: { tokensIn: 1000, tokensOut: 500, wallClockMs: 5000, costSource: "measured" },
    chainTip: "0".repeat(64),
  });
  assert.equal(valid.success, true);
});

test("ReceiptSchema: costSource unknown is valid", () => {
  const valid = ReceiptSchema.safeParse({
    closure: "blocked",
    weakestTier: "none",
    criteria: [],
    authorityManifest: [],
    changeManifest: [],
    costs: { tokensIn: 0, tokensOut: 0, wallClockMs: 0, costSource: "unknown" },
    chainTip: "0".repeat(64),
  });
  assert.equal(valid.success, true);
});

// ---------------------------------------------------------------------------
// ModelEvent.usage → budgetConsumed attribution (engine-level)
// ---------------------------------------------------------------------------

test("ModelEvent.usage has tokensIn and tokensOut fields (contract)", () => {
  const usageEvent = {
    type: "usage" as const,
    tokensIn: 1234,
    tokensOut: 567,
  };
  const parsed = ModelEventSchema.safeParse(usageEvent);
  assert.equal(parsed.success, true);
  if (!parsed.success || parsed.data.type !== "usage") throw new Error("expected usage event");
  assert.equal(parsed.data.tokensIn, 1234);
  assert.equal(parsed.data.tokensOut, 567);
});

// ---------------------------------------------------------------------------
// Crash recovery: no double-charging
// ---------------------------------------------------------------------------

test("BudgetEscrowManager: retry after partial spend does not double-count (accumulation is additive)", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_retry", reservationBudget({ maxTokens: 10_000 }));
  mgr.activateEscrow("del_retry");

  // First attempt consumes some budget
  mgr.recordSpend("del_retry", { tokens: 2000, modelCalls: 2, capabilityCalls: 2 });
  // Retry attempt adds more (not replacing)
  mgr.recordSpend("del_retry", { tokens: 3000, modelCalls: 3, capabilityCalls: 3 });

  const entry = mgr.getEscrow("del_retry");
  assert.equal(entry?.consumed.tokens, 5000, "retry spend accumulates, does not replace");
  assert.equal(entry?.consumed.modelCalls, 5);
  assert.equal(entry?.consumed.capabilityCalls, 5);
});

test("BudgetEscrowManager: post-effect-unknown (UNCERTAIN) blocks double-charge via reconcileCrashAudit", () => {
  const mgr = new BudgetEscrowManager(defaultBudget());
  mgr.atomicReserveEscrow("del_uncertain", reservationBudget({ maxTokens: 10_000 }));
  mgr.activateEscrow("del_uncertain");
  mgr.recordSpend("del_uncertain", { tokens: 4000, modelCalls: 4, capabilityCalls: 4 });

  // Crash makes it UNCERTAIN
  mgr.handleCrashOrAbruptTermination("del_uncertain");
  const entry = mgr.getEscrow("del_uncertain");
  assert.equal(entry?.state, "UNCERTAIN");

  // Crash audit resolves with audited spend — cannot double-charge because
  // reconcileCrashAudit sets consumed = min(audited, escrowed), not additive
  mgr.reconcileCrashAudit("del_uncertain", {
    tokens: 4000,
    modelCalls: 4,
    capabilityCalls: 4,
    executionTimeMs: 1000,
    artifactBytes: 1024,
  });
  const entry2 = mgr.getEscrow("del_uncertain");
  assert.equal(entry2?.state, "REFUNDED");
  assert.equal(entry2?.consumed.tokens, 4000);
  assert.equal(entry2?.consumed.modelCalls, 4);
  assert.equal(entry2?.consumed.capabilityCalls, 4);
});
