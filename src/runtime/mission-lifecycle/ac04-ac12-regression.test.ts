import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuackSystem } from "../../distributions/swe-system.js";
import { JsonFileStepAttemptJournal, stepAttemptKey } from "./step-attempt-journal.js";

test("AC-04: repeated terminal and ambiguous runs release coordination lease cleanly", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "quack-ac04-data-"));
  const workspaceRoot = await mkdtemp(join(tmpdir(), "quack-ac04-ws-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5 });
  });

  const prevKeys = {
    NVIDIA_API_KEY: process.env.NVIDIA_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
  };
  for (const k of Object.keys(prevKeys)) delete process.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(prevKeys)) {
      if (v !== undefined) process.env[k] = v;
    }
  });

  const system = createQuackSystem({ dataDir, workspaceRoot });
  t.after(async () => {
    await system.airm?.shutdown?.().catch(() => undefined);
    await system.dnpl?.shutdown?.().catch(() => undefined);
    await system.ucp?.runtime?.shutdown?.().catch(() => undefined);
  });

  const loop = system.governedMissionLoop;
  const missionId = "ac04-terminal-lease";

  const r1 = await loop.run({ missionId, objective: "Reply ready." });
  assert.equal(r1.ok, true);

  // Second and third runs on a terminal mission must refuse with loop_already_terminal, NEVER ownership_busy
  for (let i = 0; i < 3; i += 1) {
    const replay = await loop.run({ missionId, objective: "Reply ready again." });
    assert.equal(replay.ok, false);
    if (!replay.ok) {
      assert.equal(replay.error.code, "mission.loop_already_terminal");
    }
  }

  // Subsequent legitimate mission executes without lease interference
  const rNext = await loop.run({ missionId: "ac04-next-mission", objective: "Second mission." });
  assert.equal(rNext.ok, true);
});

test("AC-12: JsonFileStepAttemptJournal reserve is atomic across 12 concurrent callers and cross-instance races", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "quack-ac12-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  // 1. 12 concurrent callers on same instance, 20 rounds
  for (let round = 0; round < 20; round += 1) {
    const j = new JsonFileStepAttemptJournal(join(dir, `r${round}`));
    const key = stepAttemptKey("m", 0, "cap");
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => j.reserve({
        attemptKey: key,
        missionId: "m",
        stepIndex: 0,
        capability: "cap",
        executionId: `exec-${i}`,
      })),
    );
    assert.equal(results.filter(Boolean).length, 1, `round ${round} must permit exactly 1 winner`);
  }

  // 2. Cross-instance lockfile test (two separate journal instances sharing dataDir)
  const sharedDir = join(dir, "shared");
  const jA = new JsonFileStepAttemptJournal(sharedDir);
  const jB = new JsonFileStepAttemptJournal(sharedDir);
  const sharedKey = stepAttemptKey("m-cross", 1, "fs.write");
  const crossResults = await Promise.all([
    ...Array.from({ length: 6 }, (_, i) => jA.reserve({ attemptKey: sharedKey, missionId: "m-cross", stepIndex: 1, capability: "fs.write", executionId: `a-${i}` })),
    ...Array.from({ length: 6 }, (_, i) => jB.reserve({ attemptKey: sharedKey, missionId: "m-cross", stepIndex: 1, capability: "fs.write", executionId: `b-${i}` })),
  ]);
  assert.equal(crossResults.filter(Boolean).length, 1);

  // 3. Release -> strictly 1 concurrent re-reserve winner
  await jA.release(sharedKey, { by: "test", reason: "approval_crash" });
  const rereserve = await Promise.all(
    Array.from({ length: 8 }, (_, i) => jB.reserve({ attemptKey: sharedKey, missionId: "m-cross", stepIndex: 1, capability: "fs.write", executionId: `re-${i}` })),
  );
  assert.equal(rereserve.filter(Boolean).length, 1);
});
