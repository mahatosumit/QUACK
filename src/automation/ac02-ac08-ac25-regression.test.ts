import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuackSystem } from "../distributions/swe-system.js";
import { QuackHttpServer } from "../server/control-room.js";
import { AutomationScheduler } from "./scheduler.js";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "quack-sched-ac-"));
}

const validDef = (extra: Record<string, unknown> = {}) => ({
  name: "Regression Def",
  description: "regression",
  trigger: { type: "manual" },
  action: { objective: "Probe objective" },
  ...extra,
});

test("AC-02: event automation on mission.started does not self-amplify and stops A->B->A cycles", async (t) => {
  const dataDir = tmpDir();
  const ws = tmpDir();
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  });

  const system = createQuackSystem({ dataDir, workspaceRoot: ws });
  const server = new QuackHttpServer({ system, port: 0, authentication: false });
  t.after(async () => {
    await server.stop();
    await system.airm?.shutdown?.().catch(() => undefined);
    await system.dnpl?.shutdown?.().catch(() => undefined);
    await system.ucp?.runtime?.shutdown?.().catch(() => undefined);
  });
  await server.start();
  const base = server.address().url;

  const createRes = await fetch(`${base}/automation/definitions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-quack-csrf": "1" },
    body: JSON.stringify({
      id: "event-loop",
      name: "Self trigger guard",
      trigger: { type: "event", eventType: "mission.started" },
      action: { objective: "Reply ready." },
    }),
  });
  assert.equal(createRes.status, 201);

  const runRes = await fetch(`${base}/automation/definitions/event-loop/run`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-quack-csrf": "1" },
    body: "{}",
  });
  assert.equal(runRes.status, 202);
  await new Promise((r) => setTimeout(r, 800));
  const detail = await (await fetch(`${base}/automation/definitions/event-loop`)).json() as { runs: unknown[] };
  assert.equal(detail.runs.length, 1, "event automation must not trigger itself from its own mission.started event");

  // External mission.started event (outside automation origin) DOES trigger once and stop
  await system.events.emit("mission.started", { missionId: "external-m1", runId: "ext-r1" }, { actor: "external" });
  await new Promise((r) => setTimeout(r, 500));
  const detail2 = await (await fetch(`${base}/automation/definitions/event-loop`)).json() as { runs: unknown[] };
  assert.equal(detail2.runs.length, 2, "legitimate external event still triggers once without runaway loop");
});

test("AC-08: persist failures never poison tickChain, leak active slots, or leave ghost queued runs", async () => {
  const dir = tmpDir();
  try {
    const launches: string[] = [];
    const s = new AutomationScheduler({
      dataDir: dir,
      maxConcurrentRuns: 1,
      launcher: {
        async launch(req) {
          launches.push(req.definitionId);
          return { missionId: `m-${launches.length}`, done: Promise.resolve({ state: "COMPLETED" }) };
        },
      },
      now: () => new Date("2026-12-27T00:00:00.000Z"),
    });
    await s.load();
    await s.createDefinition(validDef({ id: "def-a", trigger: { type: "interval", intervalSeconds: 60 } }));

    // 1. enqueueRun persist failure leaves zero queued/persisted runs
    const origPersist = (s as unknown as { persist: () => Promise<void> }).persist.bind(s);
    let failNext = true;
    (s as unknown as { persist: () => Promise<void> }).persist = async () => {
      if (failNext) { failNext = false; throw new Error("injected enqueue persist failure"); }
      return origPersist();
    };
    await assert.rejects(() => s.runNow("def-a"), /injected enqueue persist failure/);
    assert.equal((await s.listRuns()).length, 0);
    await s.drain();
    assert.equal(launches.length, 0);

    // 2. startRun persist failure rolls back activeRuns/activeByDefinition and queue
    let calls = 0;
    (s as unknown as { persist: () => Promise<void> }).persist = async () => {
      calls += 1;
      if (calls === 2) throw new Error("injected startRun persist failure");
      return origPersist();
    };
    await assert.rejects(() => s.runNow("def-a"), /injected startRun persist failure/);
    (s as unknown as { persist: () => Promise<void> }).persist = origPersist;
    await s.drain();
    // Subsequent runNow succeeds and launches cleanly (no slot deadlock)
    const okRun = await s.runNow("def-a");
    await s.drain();
    assert.equal((await s.getRun(okRun.run.id))?.status, "COMPLETED");

    // 3. tick persist failure does not poison tickChain
    failNext = true;
    (s as unknown as { persist: () => Promise<void> }).persist = async () => {
      if (failNext) { failNext = false; throw new Error("injected tick persist failure"); }
      return origPersist();
    };
    await assert.rejects(() => s.tick(new Date("2026-12-27T00:05:00.000Z")), /injected tick persist failure/);
    (s as unknown as { persist: () => Promise<void> }).persist = origPersist;
    await s.tick(new Date("2026-12-27T00:06:00.000Z"));
    await s.drain();
    assert.ok(launches.length >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-25: idempotency keys are scoped per definition and survive history truncation", async () => {
  const dir = tmpDir();
  try {
    const launches: string[] = [];
    const s = new AutomationScheduler({
      dataDir: dir,
      maxHistoryEntries: 10,
      launcher: {
        async launch(req) {
          launches.push(req.definitionId);
          return { missionId: `m-${launches.length}`, done: Promise.resolve({ state: "COMPLETED" }) };
        },
      },
    });
    await s.load();
    await s.createDefinition(validDef({ id: "def-a" }));
    await s.createDefinition(validDef({ id: "def-b" }));

    const a = await s.runNow("def-a", { idempotencyKey: "shared-key" });
    const b = await s.runNow("def-b", { idempotencyKey: "shared-key" });
    await s.drain();
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, false);
    assert.deepEqual(launches, ["def-a", "def-b"]);

    // Flood 15 other runs to exceed maxHistoryEntries=10, then replay shared-key on def-a
    for (let i = 0; i < 15; i += 1) {
      await s.runNow("def-b", { idempotencyKey: `flood-${i}` });
    }
    await s.drain();
    const replayA = await s.runNow("def-a", { idempotencyKey: "shared-key" });
    assert.equal(replayA.duplicate, true);
    assert.equal(launches.filter((d) => d === "def-a").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
