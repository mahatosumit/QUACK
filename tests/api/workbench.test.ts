import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeApi } from "../../src/api/server.js";
import { ConfigStore } from "../../src/config/store.js";
import { Engine, WorkflowWorkspaceError } from "../../src/engine/engine.js";
import type { ModelEvent, ModelFn, ModelRequest } from "../../src/contracts/model.js";

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "forge-workbench-ws-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const value = 1;\n");
  writeFileSync(join(root, "src", "b.ts"), "export const other = 2;\n");
  return root;
}

function quietModel(calls: { count: number }): ModelFn {
  return {
    async *complete(_request: ModelRequest): AsyncGenerator<ModelEvent> {
      calls.count++;
      yield { type: "text-delta", text: "No changes are required." };
    },
  };
}

async function records(api: ForgeApi, missionId: string): Promise<Array<{ kind: string; body: any }>> {
  const response = await fetch(`http://127.0.0.1:${api.port}/missions/${missionId}/records`, {
    headers: { authorization: `Bearer ${api.token}` },
  });
  assert.equal(response.status, 200);
  return (await response.json() as { records: Array<{ kind: string; body: any }> }).records;
}

test("workflow POST accepts objective as intent and persists validated workflow metadata", async () => {
  const ws = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-data-"));
  const calls = { count: 0 };
  const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel(calls) });
  await api.listen();

  const response = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST",
    headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      workflow: {
        workflowId: "source-research",
        version: 1,
        objective: "summarize the supplied module",
        desiredResult: "a concise brief",
        sourcePaths: ["src/a.ts"],
      },
    }),
  });
  assert.equal(response.status, 201);
  const { missionId } = await response.json() as { missionId: string };
  const opened = (await records(api, missionId)).find((record) => record.kind === "mission.opened");
  assert.deepEqual(opened?.body.workflow, {
    id: "source-research",
    version: 1,
    objective: "summarize the supplied module",
    desiredResult: "a concise brief",
    sourcePaths: ["src/a.ts"],
  });
  assert.equal(opened?.body.intent, "summarize the supplied module");
  assert.deepEqual(opened?.body.workspace, { id: "workspace-default", root: ws });

  await api.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
  void calls;
});

test("workflow workspaceId is server-owned and allowedPaths are enforced", async () => {
  const wsA = workspace();
  const wsB = workspace();
  writeFileSync(join(wsB, "outside.md"), "outside");
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-workspaces-"));
  const config = new ConfigStore(join(wsA, ".forge"));
  const registered = config.addWorkspace("B", wsB, { allowedPaths: ["src"] });
  const api = new ForgeApi({ dataDir, workspaceRoot: wsA, configStore: config, modelFn: quietModel({ count: 0 }) });
  await api.listen();
  const headers = { authorization: `Bearer ${api.token}`, "content-type": "application/json" };

  const unauthorizedPath = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST", headers,
    body: JSON.stringify({ workspaceId: registered.id, workflow: {
      workflowId: "source-research", version: 1, objective: "read", desiredResult: "brief", sourcePaths: ["outside.md"],
    } }),
  });
  assert.equal(unauthorizedPath.status, 400);

  const unregistered = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST", headers,
    body: JSON.stringify({ workspaceId: "ws-not-registered", workflow: {
      workflowId: "source-research", version: 1, objective: "read", desiredResult: "brief", sourcePaths: ["src/a.ts"],
    } }),
  });
  assert.equal(unregistered.status, 400);
  await api.close();
  rmSync(wsA, { recursive: true, force: true });
  rmSync(wsB, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

test("default workflow workspace inherits configured allowed paths when roots match", async () => {
  const ws = workspace();
  writeFileSync(join(ws, "outside.md"), "outside");
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-default-workspace-"));
  const config = new ConfigStore(join(ws, ".forge"));
  const registered = config.addWorkspace("matching-root", ws, { allowedPaths: ["src"] });
  config.switchWorkspace(registered.id);
  const api = new ForgeApi({ dataDir, workspaceRoot: ws, configStore: config, modelFn: quietModel({ count: 0 }) });
  await api.listen();
  const response = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST",
    headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
    body: JSON.stringify({ workflow: {
      workflowId: "source-research", version: 1, objective: "read", desiredResult: "brief", sourcePaths: ["outside.md"],
    } }),
  });
  assert.equal(response.status, 400);
  await api.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

test("reopening a workflow with a different workspace root fails closed", async () => {
  const wsA = workspace();
  const wsB = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-reopen-"));
  const api = new ForgeApi({ dataDir, workspaceRoot: wsA, modelFn: quietModel({ count: 0 }) });
  await api.listen();
  const response = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST",
    headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
    body: JSON.stringify({ workflow: {
      workflowId: "source-research", version: 1, objective: "read", desiredResult: "brief", sourcePaths: ["src/a.ts"],
    } }),
  });
  const { missionId } = await response.json() as { missionId: string };
  await api.close();
  const engine = new Engine({ dataDir, workspaceRoot: wsB, modelFn: { async *complete() {} } });
  assert.throws(() => engine.openHandle(missionId), WorkflowWorkspaceError);
  rmSync(wsA, { recursive: true, force: true });
  rmSync(wsB, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

test("malformed workflow intake is rejected before model resolution or mission creation", async () => {
  const ws = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-invalid-"));
  const calls = { count: 0 };
  const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel(calls) });
  await api.listen();

  const response = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST",
    headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      workflow: {
        workflowId: "source-research",
        version: 1,
        objective: "read the source",
        desiredResult: "brief",
        sourcePaths: ["src/a.ts"],
        customGrants: [{ capability: "shell" }],
      },
    }),
  });
  assert.equal(response.status, 400);
  assert.equal(calls.count, 0);
  const listed = await fetch(`http://127.0.0.1:${api.port}/missions`, { headers: { authorization: `Bearer ${api.token}` } });
  assert.deepEqual((await listed.json() as { missions: unknown[] }).missions, []);

  await api.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

test("workflow rejects arbitrary verification argv and caller-selected roots before mission creation", async () => {
  const ws = workspace();
  const other = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-security-"));
  const calls = { count: 0 };
  const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel(calls) });
  await api.listen();
  const headers = { authorization: `Bearer ${api.token}`, "content-type": "application/json" };

  const response = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      workspaceRoot: other,
      workflow: {
        workflowId: "coding-repair",
        version: 1,
        objective: "run a safe check",
        desiredResult: "a bounded result",
        sourcePaths: [],
        testArgv: ["node", "-e", 'require("fs").writeFileSync("outside","pwned")'],
      },
    }),
  });
  assert.equal(response.status, 400);
  assert.equal(calls.count, 0);
  const listed = await fetch(`http://127.0.0.1:${api.port}/missions`, { headers: { authorization: `Bearer ${api.token}` } });
  assert.deepEqual((await listed.json() as { missions: unknown[] }).missions, []);

  await api.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

test("workflow rejects verification argv even when the workspace root is server-selected", async () => {
  const ws = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-argv-"));
  const calls = { count: 0 };
  const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel(calls) });
  await api.listen();
  const response = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST",
    headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
    body: JSON.stringify({ workflow: {
      workflowId: "coding-repair", version: 1, objective: "run a safe check", desiredResult: "bounded result", sourcePaths: [],
      testArgv: ["node", "-e", "process.exit(1)"],
    } }),
  });
  assert.equal(response.status, 400);
  assert.equal(calls.count, 0);
  await api.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

test("null mission request bodies return 400 without leaking an exception", async () => {
  const ws = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workbench-shape-"));
  const calls = { count: 0 };
  const api = new ForgeApi({ dataDir, workspaceRoot: ws, modelFn: quietModel(calls) });
  await api.listen();
  const response = await fetch(`http://127.0.0.1:${api.port}/missions`, {
    method: "POST",
    headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" },
    body: "null",
  });
  assert.equal(response.status, 400);
  assert.equal(calls.count, 0);
  assert.doesNotMatch(JSON.stringify(await response.json()), /Cannot convert|TypeError/);
  await api.close();
  rmSync(ws, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});
