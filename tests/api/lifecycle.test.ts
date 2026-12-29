// test/api/lifecycle.test.ts
// ForgeApi owns a temporary MissionStore (bootstrap parent ledger for the
// multi-agent supervisor). These tests verify the explicit, idempotent close
// lifecycle: SQLite WAL/SHM handles are released, Windows temp dirs become
// deletable, shutdown awaits active work, and startup failure cleans up.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeApi } from "../../src/api/server.js";
import type { ModelFn, ModelEvent, ModelRequest } from "../../src/contracts/model.js";

function tempDirs(prefix: string) {
  return {
    ws: mkdtempSync(join(tmpdir(), `forge-${prefix}-ws-`)),
    dataDir: mkdtempSync(join(tmpdir(), `forge-${prefix}-data-`)),
  };
}

function missionDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(root, e.name));
}

function findSqliteSidecars(root: string): string[] {
  const found: string[] = [];
  if (!existsSync(root)) return found;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) found.push(...findSqliteSidecars(full));
    else if (entry.name.endsWith("-wal") || entry.name.endsWith("-shm")) found.push(full);
  }
  return found;
}

const quietModel = { async *complete() { yield { type: "text-delta" as const, text: "ok" }; } } as ModelFn;

function cleanup(path: string): void {
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
}

test("ForgeApi: construction opens an owned temporary MissionStore and close releases SQLite resources", async () => {
  const { ws, dataDir } = tempDirs("lifecycle");
  try {
    const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel, port: 0 });
    const tmpRoot = join(ws, ".forge", "missions");
    const preCloseMissions = missionDirs(tmpRoot);
    assert.equal(preCloseMissions.length, 1, "constructor creates exactly one temporary parent MissionStore");
    assert.ok(existsSync(join(preCloseMissions[0]!, "projections.db")));
    assert.ok(existsSync(join(preCloseMissions[0]!, ".lock")), "the temporary store holds its mission lock");

    await api.close();

    // The temporary store has no remaining SQLite files; no WAL/SHM sidecars
    // remain anywhere under the forge dir and every mission dir is deletable.
    assert.equal(existsSync(preCloseMissions[0]!), true, "close must not delete journal data");
    assert.deepEqual(findSqliteSidecars(join(ws, ".forge")), []);
    assert.equal(statSync(join(preCloseMissions[0]!, "projections.db")).isFile(), true);
    cleanup(ws);
    cleanup(dataDir);
    assert.equal(existsSync(ws), false, "Windows temp workspace must be deletable after close");
  } finally {
    cleanup(ws);
    cleanup(dataDir);
  }
});

test("ForgeApi: close is idempotent and concurrent close calls share one cleanup without errors", async () => {
  const { ws, dataDir } = tempDirs("lifecycle-repeat");
  try {
    const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel, port: 0 });
    await api.listen();
    await Promise.all([api.close(), api.close(), api.close()]);
    await api.close();
    await api.close();
    cleanup(ws);
    cleanup(dataDir);
    assert.equal(existsSync(ws), false);
  } finally {
    cleanup(ws);
    cleanup(dataDir);
  }
});

test("ForgeApi: close awaits active task settlement and cleans mission stores", async () => {
  const { ws, dataDir } = tempDirs("lifecycle-active");
  let abortedObserved = false;
  const slowModel: ModelFn = {
    async *complete(req: ModelRequest): AsyncGenerator<ModelEvent> {
      for (let i = 0; i < 100; i++) {
        if (req.signal?.aborted) { abortedObserved = true; return; }
        await new Promise((r) => setTimeout(r, 10));
        yield { type: "text-delta", text: `chunk ${i} ` };
      }
    },
  };
  try {
    const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: slowModel, port: 0 });
    await api.listen();
    const res = await fetch(`http://127.0.0.1:${api.port}/missions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${api.token}` },
      body: JSON.stringify({ intent: "tell me about nepal" }),
    });
    assert.equal(res.status, 201);
    await res.json();
    const port = api.port;

    await api.close();
    assert.equal(abortedObserved, true, "close must abort and await the active task");
    assert.deepEqual(findSqliteSidecars(join(ws, ".forge")), []);
    assert.deepEqual(findSqliteSidecars(join(dataDir, "missions")), []);
    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/health`), /fetch failed|ECONNREFUSED/i);
    cleanup(ws);
    cleanup(dataDir);
    assert.equal(existsSync(ws), false);
  } finally {
    cleanup(ws);
    cleanup(dataDir);
  }
});

test("ForgeApi: startup listen failure closes the owned temporary MissionStore", async () => {
  const { ws, dataDir } = tempDirs("lifecycle-startup");
  const blocker = createNetServer();
  try {
    const port = await new Promise<number>((resolve) => {
      blocker.listen(0, "127.0.0.1", () => resolve((blocker.address() as { port: number }).port));
    });
    const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel, port, host: "127.0.0.1" });
    await assert.rejects(() => api.listen(), /EADDRINUSE/i);
    // listen() called close() on failure: owned store released, temp dir removable.
    assert.deepEqual(findSqliteSidecars(join(ws, ".forge")), []);
    cleanup(ws);
    cleanup(dataDir);
    assert.equal(existsSync(ws), false);
    await api.close(); // still safe after startup failure
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    cleanup(ws);
    cleanup(dataDir);
  }
});

test("ForgeApi: normal mission operation still works across close lifecycle", async () => {
  const { ws, dataDir } = tempDirs("lifecycle-normal");
  try {
    const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel, port: 0 });
    await api.listen();
    const headers = { "content-type": "application/json", authorization: `Bearer ${api.token}` };
    const res = await fetch(`http://127.0.0.1:${api.port}/missions`, {
      method: "POST", headers, body: JSON.stringify({ intent: "say hello" }),
    });
    assert.equal(res.status, 201);
    const { missionId } = await res.json() as { missionId: string };
    // wait for closure
    for (let i = 0; i < 100; i++) {
      const st = await fetch(`http://127.0.0.1:${api.port}/missions/${missionId}`, { headers });
      const body = await st.json() as { status?: string };
      if (body.status === "closed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const records = await fetch(`http://127.0.0.1:${api.port}/missions/${missionId}/records`, { headers });
    const body = await records.json() as { records: Array<{ kind: string }> };
    assert.ok(body.records.some((r) => r.kind === "mission.closed"), "mission still closes normally");
    await api.close();
    assert.deepEqual(findSqliteSidecars(join(ws, ".forge")), []);
    assert.deepEqual(findSqliteSidecars(join(dataDir, "missions")), []);
    cleanup(ws);
    cleanup(dataDir);
  } finally {
    cleanup(ws);
    cleanup(dataDir);
  }
});
