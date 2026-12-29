import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { LocalEnvironment, sha256Hex } from "../../src/environments/local.js";

function waitForLine(child: ReturnType<typeof spawn>, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.split(/\r?\n/).includes(expected)) {
        child.stdout?.off("data", onData);
        resolve();
      }
    };
    child.stdout?.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== null && !buffer.split(/\r?\n/).includes(expected)) reject(new Error(`child exited before ${expected}: ${buffer}`));
    });
  });
}

test("compare-and-swap refuses a second-process update after precondition evaluation", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-cas-process-"));
  const file = join(root, "target.txt");
  const barrier = join(root, "barrier");
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const before = Buffer.from("before");
    const concurrent = Buffer.from("concurrent update");
    writeFileSync(file, before);
    child = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import { writeFileSync } from "node:fs";
       import { readFileSync } from "node:fs";
       const barrier = process.argv[1];
       while (true) { try { if (readFileSync(barrier, "utf8") === "go") break; } catch {} }
       writeFileSync(process.argv[2], Buffer.from(${JSON.stringify(concurrent.toString("utf8"))}));
       writeFileSync(barrier, "done");
       console.log("done");`,
      barrier,
      file,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const childDone = waitForLine(child, "done");

    const env = new LocalEnvironment(root, {
      onCasPreconditionEvaluated: () => {
        writeFileSync(barrier, "go");
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (true) {
          try {
            if (readFileSync(barrier, "utf8") === "done") return;
          } catch {}
          Atomics.wait(wait, 0, 0, 1);
        }
      },
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => {
          assert.throws(() => env.compareAndSwapFile("target.txt" as never, sha256Hex(before), Buffer.from("replacement")), /CAS precondition failed/);
        }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("CAS test timed out")), 5000); }),
      ]);
      void result;
    } finally {
      if (timer) clearTimeout(timer);
    }
    await childDone;
    assert.equal(readFileSync(file, "utf8"), concurrent.toString("utf8"));
    assert.throws(() => readFileSync(join(root, "target.txt.forge-lock", "owner.json"), "utf8"), /ENOENT/);
  } finally {
    child?.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("compare-and-swap times out on a live lock without overwriting", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-cas-lock-"));
  const file = join(root, "target.txt");
  try {
    writeFileSync(file, "before");
    const lockDir = join(root, "target.txt.forge-lock");
    // The current process is deliberately reported as the owner, so stale-lock
    // recovery must not remove it while the acquisition timeout is active.
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token: "held", createdAt: new Date().toISOString() }));
    const env = new LocalEnvironment(root, { casLockTimeoutMs: 25 });
    assert.throws(() => env.compareAndSwapFile("target.txt" as never, sha256Hex(Buffer.from("before")), Buffer.from("replacement")), /lock acquisition timed out/);
    assert.equal(readFileSync(file, "utf8"), "before");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cooperating second FORGE process cannot write through the transaction lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-cas-cooperating-"));
  const file = join(root, "target.txt");
  const barrier = join(root, "barrier");
  const resultFile = join(root, "child-result");
  let child: ReturnType<typeof spawn> | undefined;
  try {
    writeFileSync(file, "before");
    child = spawn(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      `import { writeFileSync, readFileSync } from "node:fs";
       import { LocalEnvironment, sha256Hex } from "./src/environments/local.ts";
       const root = process.argv[1], barrier = process.argv[2], target = process.argv[3], result = process.argv[4];
       while (readFileSync(barrier, "utf8") !== "go") {}
       try { new LocalEnvironment(root, { casLockTimeoutMs: 30 }).compareAndSwapFile("target.txt", sha256Hex(Buffer.from("before")), Buffer.from("child")); writeFileSync(result, "unexpected-success"); }
       catch (error) { writeFileSync(result, String(error)); }`,
      root, barrier, file, resultFile,
    ], { stdio: ["ignore", "ignore", "pipe"] });

    const env = new LocalEnvironment(root, {
      onCasPreconditionEvaluated: () => {
        writeFileSync(barrier, "go");
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(resultFile)) Atomics.wait(wait, 0, 0, 1);
      },
    });
    const outcome = env.compareAndSwapFile("target.txt" as never, sha256Hex(Buffer.from("before")), Buffer.from("parent"));
    assert.equal(outcome.afterHash, sha256Hex(Buffer.from("parent")));
    assert.match(readFileSync(resultFile, "utf8"), /lock acquisition timed out/);
    assert.equal(readFileSync(file, "utf8"), "parent");
  } finally {
    child?.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("compare-and-swap recovers a lock left by a dead process", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-cas-stale-"));
  const file = join(root, "target.txt");
  try {
    writeFileSync(file, "before");
    const lockDir = join(root, "target.txt.forge-lock");
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: 999999, token: "dead", createdAt: new Date().toISOString() }));
    const env = new LocalEnvironment(root, { casLockTimeoutMs: 100 });
    env.compareAndSwapFile("target.txt" as never, sha256Hex(Buffer.from("before")), Buffer.from("after"));
    assert.equal(readFileSync(file, "utf8"), "after");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compare-and-swap never falls back to an unconditional write when the target is not a file", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-cas-rename-"));
  const directory = join(root, "target.txt");
  try {
    mkdirSync(directory);
    const env = new LocalEnvironment(root);
    assert.throws(() => env.compareAndSwapFile("target.txt" as never, null, Buffer.from("replacement")), /EISDIR|CAS replacement failed|EFFECT_UNKNOWN/);
    assert.equal(existsSync(directory), true);
    assert.equal(statSync(directory).isDirectory(), true, "the target remains a directory; no fallback file write occurred");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
