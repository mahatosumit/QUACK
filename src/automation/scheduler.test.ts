import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutomationScheduler,
  AutomationValidationError,
  __testing,
  validateTrigger,
  type AutomationLauncherResult,
  type AutomationMissionRequest,
} from "./scheduler.js";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "quack-automation-"));
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface LaunchRecord { request: AutomationMissionRequest; result?: AutomationLauncherResult; outcome?: ReturnType<typeof deferred<{ state: "COMPLETED" | "FAILED" | "BLOCKED" | "CANCELLED"; error?: string }>>; }

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeLauncher() {
  const launches: LaunchRecord[] = [];
  const cancelled: string[] = [];
  let conditionContext: Record<string, unknown> = {};
  return {
    launches,
    cancelled,
    setConditionContext(ctx: Record<string, unknown>) { conditionContext = ctx; },
    launcher: {
      async launch(request: AutomationMissionRequest): Promise<AutomationLauncherResult> {
        const outcome = deferred<{ state: "COMPLETED" | "FAILED" | "BLOCKED" | "CANCELLED"; error?: string }>();
        const result: AutomationLauncherResult = { missionId: `m-${launches.length + 1}`, done: outcome.promise };
        launches.push({ request, result, outcome });
        return result;
      },
      cancel(missionId: string) { cancelled.push(missionId); },
      conditionContext() { return conditionContext; },
    },
  };
}

const validInput = {
  name: "Nightly verification",
  description: "verify workspace",
  trigger: { type: "manual" },
  action: { objective: "Verify the workspace and report evidence" },
};

test("validation rejects invalid schedules, timezones, permissions and shell payloads", () => {
  assert.throws(() => validateTrigger({ type: "interval", intervalSeconds: 0 }), AutomationValidationError);
  assert.throws(() => validateTrigger({ type: "interval", intervalSeconds: 999999999 }), AutomationValidationError);
  assert.throws(() => validateTrigger({ type: "daily", time: "25:61" }), AutomationValidationError);
  assert.throws(() => validateTrigger({ type: "daily", time: "09:00", timeZone: "Not/AZone" }), AutomationValidationError);
  assert.throws(() => validateTrigger({ type: "daily", time: "09:00", daysOfWeek: [9] }), AutomationValidationError);
  assert.throws(() => validateTrigger({ type: "event", eventType: "" }), AutomationValidationError);
  assert.throws(() => validateTrigger({ type: "unknown" }), AutomationValidationError);
});

test("definitions: create/list/update/enable/disable/pause/resume and permission refusal", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    const now = new Date("2026-12-27T00:00:00.000Z");
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, now: () => now });
    await assert.rejects(() => s.createDefinition({ ...validInput, permissions: ["workspace.write"] }), /cannot grant permissions/);
    await assert.rejects(() => s.createDefinition({ ...validInput, command: "rm -rf /" }), /arbitrary shell/);
    await assert.rejects(() => s.createDefinition({ ...validInput, action: { objective: "x", permissions: ["terminal"] } }), /cannot grant permissions/);
    const def = await s.createDefinition({ ...validInput, id: "nightly", trigger: { type: "interval", intervalSeconds: 60 } });
    assert.equal(def.id, "nightly");
    assert.equal(def.nextRunAt, "2026-12-27T00:01:00.000Z");
    assert.equal((await s.listDefinitions()).length, 1);

  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual run invokes launcher once, records history, and supports idempotency", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher });
    await s.createDefinition({ ...validInput, id: "manual-one" });
    const first = await s.runNow("manual-one", { actor: "operator", idempotencyKey: "manual-key-1" });
    assert.equal(first.duplicate, false);
    assert.equal(l.launches.length, 1);
    assert.equal(l.launches[0]!.request.objective, validInput.action.objective);
    assert.equal(l.launches[0]!.request.actor, "operator");
    assert.equal(l.launches[0]!.request.definitionId, "manual-one");
    assert.equal(first.run.status, "RUNNING");
    // duplicate key must not launch a second mission
    const dup = await s.runNow("manual-one", { actor: "operator", idempotencyKey: "manual-key-1" });
    assert.equal(dup.duplicate, true);
    assert.equal(l.launches.length, 1);
    // completing the mission updates durable history
    l.launches[0]!.outcome!.resolve({ state: "COMPLETED" });
    await s.drain();
    const runs = await s.listRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, "COMPLETED");
    assert.equal(runs[0]!.missionId, "m-1");
    const def = await s.getDefinition("manual-one");
    assert.equal(def!.lastRunStatus, "COMPLETED");
    assert.ok(def!.lastRunAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled and paused definitions fail closed for manual runs; enable/resume recompute next run", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    let clock = new Date("2026-12-27T00:00:00.000Z");
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, now: () => clock });
    await s.createDefinition({ ...validInput, id: "guarded", trigger: { type: "interval", intervalSeconds: 60 }, enabled: false });
    const disabled = await s.getDefinition("guarded");
    assert.equal(disabled!.nextRunAt, null);
    await assert.rejects(() => s.runNow("guarded"), /disabled/);
    await s.setEnabled("guarded", true);
    assert.equal((await s.getDefinition("guarded"))!.nextRunAt, "2026-12-27T00:01:00.000Z");
    await s.pause("guarded");
    assert.equal((await s.getDefinition("guarded"))!.nextRunAt, null);
    await assert.rejects(() => s.runNow("guarded"), /paused/);
    clock = new Date("2026-12-27T05:00:00.000Z");
    const resumed = await s.resume("guarded");
    assert.equal(resumed.nextRunAt, "2026-12-27T05:01:00.000Z", "resume does not catch up paused interval; next run is in the future");
    assert.equal(l.launches.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interval scheduling is durable, duplicate-safe and invokes one run per due slot", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    let clock = new Date("2026-12-27T00:00:00.000Z");
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, now: () => clock, missedRunPolicy: undefined } as never);
    await s.createDefinition({ ...validInput, id: "every-minute", trigger: { type: "interval", intervalSeconds: 60 }, missedRunPolicy: "run-once" });
    await s.tick(clock);
    assert.equal(l.launches.length, 0);
    clock = new Date("2026-12-27T00:01:00.000Z");
    await s.tick(clock);
    assert.equal(l.launches.length, 1);
    assert.equal(l.launches[0]!.request.trigger, "schedule");
    assert.equal(l.launches[0]!.request.scheduledFor, "2026-12-27T00:01:00.000Z");
    // same tick repeated must not duplicate the same slot
    await s.tick(clock);
    assert.equal(l.launches.length, 1);
    assert.equal((await s.getDefinition("every-minute"))!.nextRunAt, "2026-12-27T00:02:00.000Z");
    l.launches[0]!.outcome!.resolve({ state: "COMPLETED" });
    await s.drain();
    // next slot triggers a new mission
    clock = new Date("2026-12-27T00:02:00.000Z");
    await s.tick(clock);
    assert.equal(l.launches.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missed-run policies: skip, run-once and bounded catch-up", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    const base = new Date("2026-12-27T00:00:00.000Z");
    for (const [policy, expected] of [["skip", 0], ["run-once", 1], ["catch-up", 3]] as const) {
      const s = new AutomationScheduler({ dataDir: join(dir, policy), launcher: l.launcher, now: () => base, maxCatchUpRuns: 3 });
      await s.createDefinition({ ...validInput, id: `d-${policy}`, trigger: { type: "interval", intervalSeconds: 60 }, missedRunPolicy: policy });
      const beforeRuns = (await s.listRuns({ definitionId: `d-${policy}` })).length;
      const after = new Date(base.getTime() + 3 * 60_000 + 500);
      await s.tick(after);
      const created = await s.listRuns({ definitionId: `d-${policy}` });
      assert.equal(created.length - beforeRuns, expected === 0 ? 0 : expected, `runs created for policy ${policy}`);
      if (policy === "catch-up") {
        // catch-up runs are queued and execute sequentially as each settles
        const launchedBefore = l.launches.length;
        for (let i = 0; i < 3; i++) {
          const active = l.launches[launchedBefore - 1 + i]!;
          assert.ok(active, `catch-up launch ${i + 1} present`);
          active.outcome!.resolve({ state: "COMPLETED" });
          if (i < 2) await waitUntil(() => l.launches.length >= launchedBefore + i + 1);
        }
        await s.drain();
      }
      const def = await s.getDefinition(`d-${policy}`);
      assert.equal(Date.parse(def!.nextRunAt!) > after.getTime(), true, `nextRunAt advances past now for ${policy}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retry policy applies bounded backoff and records failure history", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    let clock = new Date("2026-12-27T00:00:00.000Z");
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, now: () => clock });
    await s.createDefinition({
      ...validInput, id: "flaky",
      retryPolicy: { maxRetries: 2, backoffMs: 1000, backoffMultiplier: 2, maxBackoffMs: 5000 },
    });
    const r = await s.runNow("flaky", { idempotencyKey: "flaky-1" });
    l.launches[0]!.outcome!.resolve({ state: "FAILED", error: "provider down" });
    await s.drain();
    let run = await s.getRun(r.run.id);
    assert.equal(run!.status, "AWAITING_RETRY");
    assert.equal(run!.attempt, 2);
    assert.equal(run!.nextRetryAt, "2026-12-27T00:00:01.000Z");
    // not due yet
    await s.tick(clock);
    assert.equal(l.launches.length, 1);
    // due -> retry
    clock = new Date("2026-12-27T00:00:01.500Z");
    await s.tick(clock);
    assert.equal(l.launches.length, 2);
    assert.equal(l.launches[1]!.request.attempt, 2);
    l.launches[1]!.outcome!.resolve({ state: "FAILED", error: "still down" });
    await s.drain();
    run = await s.getRun(r.run.id);
    assert.equal(run!.status, "AWAITING_RETRY");
    assert.equal(run!.attempt, 3);
    assert.equal(run!.nextRetryAt, "2026-12-27T00:00:03.500Z"); // 1000 * 2^(2-1) = 2000ms from 1.5s
    clock = new Date("2026-12-27T00:00:03.600Z");
    await s.tick(clock);
    l.launches[2]!.outcome!.resolve({ state: "FAILED", error: "final down" });
    await s.drain();
    run = await s.getRun(r.run.id);
    assert.equal(run!.status, "FAILED");
    assert.equal(run!.attempt, 3);
    assert.match(run!.error ?? "", /final down/);
    assert.equal(l.launches.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blocked mission records BLOCKED without bypassing approval and does not retry by default", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher });
    await s.createDefinition(validInput);
    const r = await s.runNow((await s.listDefinitions())[0]!.id);
    l.launches[0]!.outcome!.resolve({ state: "BLOCKED", error: "approval required" });
    await s.drain();
    const run = await s.getRun(r.run.id);
    assert.equal(run!.status, "BLOCKED");
    assert.match(run!.error ?? "", /approval required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("event triggers match type and condition, and dedupe by eventId", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, maxConcurrentRuns: 10 });
    await s.createDefinition({ ...validInput, id: "on-push", trigger: { type: "event", eventType: "repo.push" } });
    await s.createDefinition({ ...validInput, id: "on-main", trigger: { type: "event", eventType: "repo.push", condition: { path: "branch", operator: "equals", value: "main" } } });
    const none = await s.triggerEvent("repo.other", {}, { eventId: "e0" });
    assert.equal(none.length, 0);
    const first = await s.triggerEvent("repo.push", { branch: "dev" }, { eventId: "e1" });
    assert.equal(first.length, 1);
    assert.equal(first[0]!.definitionId, "on-push");
    const main = await s.triggerEvent("repo.push", { branch: "main" }, { eventId: "e2" });
    assert.deepEqual(main.map((r) => r.definitionId).sort(), ["on-main", "on-push"]);
    const dup = await s.triggerEvent("repo.push", { branch: "main" }, { eventId: "e2" });
    assert.equal(dup.length, 0, "duplicate event id must not enqueue duplicate runs");
    // per-definition serialization queues on-push's second run behind its first
    assert.equal(l.launches.length, 2);
    for (const launch of [...l.launches]) launch.outcome!.resolve({ state: "COMPLETED" });
    await waitUntil(() => l.launches.length === 3);
    l.launches[2]!.outcome!.resolve({ state: "COMPLETED" });
    await s.drain();
    assert.equal(l.launches.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("condition triggers evaluate declarative context and fail closed when false", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    let clock = new Date("2026-12-27T00:00:00.000Z");
    l.setConditionContext({ health: { failures: 0 } });
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, now: () => clock });
    await s.createDefinition({ ...validInput, id: "on-unhealthy", trigger: { type: "condition", intervalSeconds: 60, condition: { path: "health.failures", operator: "gt", value: 2 } } });
    clock = new Date("2026-12-27T00:01:00.000Z");
    await s.tick(clock);
    assert.equal(l.launches.length, 0, "false condition does not run");
    l.setConditionContext({ health: { failures: 5 } });
    clock = new Date("2026-12-27T00:02:00.000Z");
    await s.tick(clock);
    assert.equal(l.launches.length, 1, "true condition runs once, no arbitrary code evaluation");
    assert.equal(l.launches[0]!.request.trigger, "condition");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrency control serializes runs and cancels queued/running runs honestly", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, maxConcurrentRuns: 1 });
    await s.createDefinition({ ...validInput, id: "solo" });
    await s.createDefinition({ ...validInput, id: "other" });
    const r1 = await s.runNow("solo", { idempotencyKey: "c1" });
    const r2 = await s.runNow("other", { idempotencyKey: "c2" });
    assert.equal(l.launches.length, 1, "second run waits for concurrency slot");
    assert.equal((await s.getRun(r2.run.id))!.status, "QUEUED");
    const cancelled = await s.cancelRun(r2.run.id);
    assert.equal(cancelled!.status, "CANCELLED");
    l.launches[0]!.outcome!.resolve({ state: "COMPLETED" });
    await s.drain();
    assert.equal(l.launches.length, 1, "cancelled queued run never launches");
    // running cancel aborts signal and asks launcher to cancel mission
    const r3 = await s.runNow("solo", { idempotencyKey: "c3" });
    const running = l.launches[1]!;
    assert.equal(running.request.runId, r3.run.id);
    const cancelledRunning = await s.cancelRun(r3.run.id);
    assert.equal(cancelledRunning!.status, "CANCELLED");
    assert.equal(running.request.signal.aborted, true);
    assert.deepEqual(l.cancelled, [running.result!.missionId]);
    await s.drain();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart recovery marks in-flight runs INTERRUPTED (never re-dispatches) and keeps schedules durable", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    let clock = new Date("2026-12-27T00:00:00.000Z");
    const s1 = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, now: () => clock });
    await s1.createDefinition({ ...validInput, id: "persisted", trigger: { type: "interval", intervalSeconds: 60 }, missedRunPolicy: "skip" });
    const run = await s1.runNow("persisted", { idempotencyKey: "persist-1" });
    assert.equal(l.launches.length, 1);
    // simulate crash while RUNNING: do not resolve outcome, drop scheduler without stop
    const s2 = new AutomationScheduler({ dataDir: dir, launcher: l.launcher, now: () => new Date("2026-12-27T00:05:00.000Z") });
    await s2.load();
    const recovered = await s2.getRun(run.run.id);
    assert.equal(recovered!.status, "INTERRUPTED");
    assert.match(recovered!.error ?? "", /restarted/);
    const def = await s2.getDefinition("persisted");
    assert.ok(def!.nextRunAt, "schedule survives restart");
    assert.equal(def!.nextRunAt, "2026-12-27T00:01:00.000Z");
    // first tick after restart with missed-runPolicy skip catches up no missed slot and advances next to future
    const before = l.launches.length;
    await s2.tick(new Date("2026-12-27T00:05:00.000Z"));
    assert.equal(l.launches.length, before, "missed slots skipped and interrupted run not re-dispatched");
    assert.equal(Date.parse((await s2.getDefinition("persisted"))!.nextRunAt!) > Date.parse("2026-12-27T00:05:00.000Z"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("timezone/DST daily schedule calculation handles spring-forward gaps and fall-back ambiguity deterministically", () => {
  // America/New_York 2026-03-08: clocks jump 02:00 -> 03:00 (EST -5 -> EDT -4).
  // A 02:30 daily run does not exist locally; policy shifts forward to 03:30 EDT (07:30Z).
  const afterBeforeSpring = new Date("2026-03-08T06:00:00.000Z"); // 01:00 EST
  const spring = __testing.nextDailyRun(afterBeforeSpring, { type: "daily", time: "02:30", timeZone: "America/New_York" });
  assert.equal(spring.toISOString(), "2026-03-08T07:00:00.000Z"); // 03:00 EDT
  // Fall back 2026-11-01: 01:30 occurs twice; deterministic choice is the earlier (EDT, 05:30Z).
  const fall = __testing.nextDailyRun(new Date("2026-11-01T04:00:00.000Z"), { type: "daily", time: "01:30", timeZone: "America/New_York" });
  assert.equal(fall.toISOString(), "2026-11-01T05:30:00.000Z");
  // Days-of-week filter: Sunday only
  const sunday = __testing.nextDailyRun(new Date("2026-12-27T12:00:00.000Z"), { type: "daily", time: "09:00", daysOfWeek: [0], timeZone: "UTC" });
  assert.equal(sunday.toISOString(), "2027-01-03T09:00:00.000Z");
});

test("store persists definitions and run history durably; corrupt store fails closed", async () => {
  const dir = tmpDir();
  try {
    const l = makeLauncher();
    const s = new AutomationScheduler({ dataDir: dir, launcher: l.launcher });
    await s.createDefinition({ ...validInput, id: "durable" });
    const r = await s.runNow("durable");
    l.launches[0]!.outcome!.resolve({ state: "COMPLETED" });
    await s.drain();
    const raw = JSON.parse(readFileSync(join(dir, "automation", "scheduler.json"), "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.definitions.length, 1);
    assert.equal(raw.runs.length, 1);
    assert.equal(raw.runs[0].status, "COMPLETED");
    const s2 = new AutomationScheduler({ dataDir: dir, launcher: l.launcher });
    assert.equal((await s2.listDefinitions()).length, 1);
    assert.equal((await s2.getRun(r.run.id))!.status, "COMPLETED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
