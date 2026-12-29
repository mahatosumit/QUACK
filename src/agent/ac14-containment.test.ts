import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileContained, writeFileContainedAtomic } from "../tools/workspace-paths.js";
import { createWorkspaceToolExecutor } from "./workspace-tool-executor.js";
import { createQuackSystem } from "../distributions/swe-system.js";
import { QuackHttpServer } from "../server/index.js";

test("AC-14: writeFileContainedAtomic overwrite:false refuses existing file without clobbering", () => {
  const ws = mkdtempSync(join(tmpdir(), "quack-ac14-ow-"));
  try {
    writeFileContainedAtomic(ws, "a.txt", "original", { overwrite: false });
    assert.throws(
      () => writeFileContainedAtomic(ws, "a.txt", "replacement", { overwrite: false }),
      /File already exists/,
    );
    assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "original");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("AC-14: readFileContained and grep_search fail closed on junctions and symlinks", () => {
  const ws = mkdtempSync(join(tmpdir(), "quack-ac14-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "quack-ac14-out-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "TOP_SECRET_OUTSIDE_TOKEN", "utf8");
    mkdirSync(join(ws, "sub"), { recursive: true });
    writeFileSync(join(ws, "sub", "normal.txt"), "safe content", "utf8");
    const linkDir = join(ws, "sub", "escape");
    try {
      symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return; // Host policy forbids junction/symlink creation
    }
    assert.throws(
      () => readFileContained(ws, "sub/escape/secret.txt"),
      /symlink|junction|outside/i,
    );
    const exec = createWorkspaceToolExecutor({ workspaceRoot: ws });
    return Promise.resolve(exec("grep_search", { pattern: "TOP_SECRET_OUTSIDE_TOKEN" }, { taskId: "t", actor: "test", workspaceRoot: ws } as never)).then((res: any) => {
      assert.equal(res.count, 0, "grep_search must never traverse junction/symlink outside workspace");
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("AC-14: HTTP /workspace/tree and /workspace/file exclude and deny symlinks/junctions and prefix collisions", async () => {
  const ws = mkdtempSync(join(tmpdir(), "quack-ac14-http-ws-"));
  const sibling = mkdtempSync(join(tmpdir(), "quack-ac14-http-ws-sib-"));
  const dataDir = mkdtempSync(join(tmpdir(), "quack-ac14-http-data-"));
  const system = createQuackSystem({ dataDir, workspaceRoot: ws });
  const server = new QuackHttpServer({ system, port: 0, authentication: false });
  try {
    writeFileSync(join(ws, "inside.txt"), "hello workspace", "utf8");
    writeFileSync(join(sibling, "secret.txt"), "OUTSIDE_SECRET", "utf8");
    try {
      symlinkSync(sibling, join(ws, "escaped-link"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      return; // Host policy forbids junction/symlink creation
    }
    await server.start();
    const base = server.address().url;

    const treeRes = await fetch(`${base}/workspace/tree`);
    assert.equal(treeRes.status, 200);
    const treeBody = JSON.stringify(await treeRes.json());
    assert.equal(treeBody.includes("escaped-link"), false, "workspace tree must omit symlink/junction entries");
    assert.equal(treeBody.includes("inside.txt"), true);

    const fileEscapeRes = await fetch(`${base}/workspace/file?path=${encodeURIComponent("escaped-link/secret.txt")}`);
    assert.equal(fileEscapeRes.status, 403);

    const prefixEscapeRes = await fetch(`${base}/workspace/file?path=${encodeURIComponent(`../${sibling.split(/[\\/]/).at(-1)}/secret.txt`)}`);
    assert.equal(prefixEscapeRes.status, 403);

    const okRes = await fetch(`${base}/workspace/file?path=${encodeURIComponent("inside.txt")}`);
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json() as { content?: string };
    assert.equal(okJson.content, "hello workspace");
  } finally {
    await server.stop();
    await system.airm.shutdown();
    await system.dnpl.shutdown();
    await system.ucp.runtime.shutdown();
    rmSync(ws, { recursive: true, force: true });
    rmSync(sibling, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
