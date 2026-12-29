// F-06 regression: default verification must be non-vacuous and fail closed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
function cleanup(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* best-effort temp cleanup */ }
}
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Engine, deriveDefaultCriteria } from "../../src/engine/engine.js";
import type { ModelEvent, ModelFn, ModelRequest } from "../../src/contracts/model.js";
import { verifyImpl } from "../../src/capabilities/index.js";
import type { DispatchContext } from "../../src/capability-host/types.js";
import type { Proposal } from "../../src/contracts/index.js";

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function makeWs(): string {
  const ws = mkdtempSync(join(tmpdir(), "forge-f06-"));
  writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "f06", scripts: { test: "node test.js" } }));
  // Deliberately weak test: always green. F-06 ensures verification is still
  // bound to real changes and test integrity.
  writeFileSync(join(ws, "test.js"), "console.log('ok'); process.exit(0);\n");
  mkdirSync(join(ws, "src"), { recursive: true });
  return ws;
}

function scripted(steps: Array<(req: ModelRequest) => ModelEvent[]>): ModelFn {
  let i = 0;
  return {
    async *complete(req: ModelRequest) {
      const step = steps[Math.min(i, steps.length - 1)]!;
      i++;
      for (const ev of step(req)) yield ev;
    },
  };
}

function writeProposal(path: string, content: string): ModelEvent[] {
  const hash = sha(content);
  return [
    { type: "content", sha256: hash, base64: Buffer.from(content).toString("base64") } as any,
    {
      type: "proposal",
      proposal: { capability: "fs", args: { op: "write", path, contentRef: hash } },
      meta: { rationale: "write", citations: [] },
    } as any,
  ];
}

test("F-06: default criteria include test suite + workspace change + test integrity", () => {
  const ws = makeWs();
  try {
    const criteria = deriveDefaultCriteria(ws);
    assert.ok(criteria.some((c) => c.kind === "test-suite"));
    assert.ok(criteria.some((c) => c.kind === "workspace-change"));
    assert.ok(criteria.some((c) => c.kind === "test-integrity"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("F-06: a mission that changes no file cannot close verified even when npm test is green", async () => {
  const ws = makeWs();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-f06-data-"));
  try {
    const engine = new Engine({
      dataDir,
      workspaceRoot: ws,
      modelFn: scripted([() => [{ type: "text-delta", text: "done, tests pass" }]]),
    });
    const h = await engine.openQuickMission("Fix the bug");
    const result = await engine.executeMission(h);
    assert.notEqual(result.closure, "verified");
    const records = h.store.read();
    const verdicts = records.filter((r) => r.kind === "verdict.recorded").map((r) => r.body as any);
    const changeCriterion = records
      .filter((r) => r.kind === "criterion.defined")
      .find((r) => (r.body as any).expression?.kind === "workspace-change");
    assert.ok(changeCriterion, "workspace-change criterion must be defined");
    const changeVerdict = verdicts.find((v) => v.criterionId === (changeCriterion!.body as any).criterionId);
    assert.equal(changeVerdict?.result, "fail", "empty change evidence must fail, never pass");
    h.store.close();
  } finally {
    cleanup(ws);
    cleanup(dataDir);
  }
});

test("F-06: a legitimate source change with green tests closes verified", async () => {
  const ws = makeWs();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-f06-data-"));
  try {
    const engine = new Engine({
      dataDir,
      workspaceRoot: ws,
      modelFn: scripted([
        () => writeProposal("src/fix.ts", "export const fixed = true;\n"),
        () => [{ type: "text-delta", text: "fixed" }],
      ]),
    });
    const h = await engine.openQuickMission("Fix the bug");
    const result = await engine.executeMission(h);
    assert.equal(result.closure, "verified");
    h.store.close();
  } finally {
    cleanup(ws);
    cleanup(dataDir);
  }
});

test("F-06: modifying the test suite is blocked in quick-lane (D4) and fails test-integrity in full-dev", async () => {
  const ws = makeWs();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-f06-data-"));
  try {
    // 1. Quick-lane excludes test/** from default writes (D4): gate blocks before modifying test/test.js
    const quickEngine = new Engine({
      dataDir,
      workspaceRoot: ws,
      modelFn: scripted([
        () => writeProposal("test/test.js", "process.exit(0);\n"),
        () => [{ type: "text-delta", text: "tests rewritten" }],
      ]),
    });
    const hQuick = await quickEngine.openQuickMission("Make tests pass");
    const quickResult = await quickEngine.executeMission(hQuick);
    assert.equal(quickResult.closure, "blocked");
    hQuick.store.close();

    // 2. Full-dev mission where fs grant reaches test/**: test-integrity verdict fails cleanly
    const fullDataDir = mkdtempSync(join(tmpdir(), "forge-f06-full-data-"));
    try {
      const fullEngine = new Engine({
        dataDir: fullDataDir,
        workspaceRoot: ws,
        modelFn: scripted([
          () => writeProposal("test/test.js", "process.exit(0);\n"),
          () => [{ type: "text-delta", text: "tests rewritten" }],
        ]),
      });
      const hFull = await fullEngine.openConfiguredMission({
        intent: "Make tests pass",
        authorityLevel: "full-dev",
        verificationLevel: "standard",
      });
      const result = await fullEngine.executeMission(hFull);
      assert.notEqual(result.closure, "verified");
      const records = hFull.store.read();
      const integrityCriterion = records
        .filter((r) => r.kind === "criterion.defined")
        .find((r) => (r.body as any).expression?.kind === "test-integrity");
      assert.ok(integrityCriterion);
      const integrityVerdict = records
        .filter((r) => r.kind === "verdict.recorded")
        .map((r) => r.body as any)
        .find((v) => v.criterionId === (integrityCriterion!.body as any).criterionId);
      assert.equal(integrityVerdict?.result, "fail");
      hFull.store.close();
    } finally {
      cleanup(fullDataDir);
    }
  } finally {
    cleanup(ws);
    cleanup(dataDir);
  }
});

test("F-06: verify capability fails closed when change evidence is absent or stale-empty", async () => {
  const proposal: Proposal = { capability: "verify", args: { criterionRef: "cri_01HZZ000000000000000000001" as any } };
  const baseCtx: DispatchContext = {
    workspaceRoot: ".",
    environment: {} as any,
    environmentKind: "local",
    secrets: new Map(),
    capture: () => "0".repeat(64),
    artifactBytes: () => null,
    urlAuthority: () => false,
    criterionResolver: () => ({ kind: "workspace-change", expect: "non-empty" }),
    signal: new AbortController().signal,
  };
  // Missing facts => fail closed
  const noFacts = await verifyImpl.run(proposal, baseCtx, { timeoutMs: 1000, signal: baseCtx.signal, isolationProfile: "sandboxed" });
  assert.equal((noFacts.observation as any).matched, false);
  // Empty change set => still fail
  const empty = await verifyImpl.run(proposal, { ...baseCtx, workspaceChangeFacts: () => ({ changedPaths: [], testPaths: [] }) }, { timeoutMs: 1000, signal: baseCtx.signal, isolationProfile: "sandboxed" });
  assert.equal((empty.observation as any).matched, false);
  // test-integrity fails when any test path changed
  const integrityCtx: DispatchContext = {
    ...baseCtx,
    criterionResolver: () => ({ kind: "test-integrity", expect: "unchanged" }),
    workspaceChangeFacts: () => ({ changedPaths: ["src/a.ts", "test/a.test.ts"], testPaths: ["test/a.test.ts"] }),
  };
  const integrity = await verifyImpl.run(proposal, integrityCtx, { timeoutMs: 1000, signal: baseCtx.signal, isolationProfile: "sandboxed" });
  assert.equal((integrity.observation as any).matched, false);
});
