import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeApi } from "../../src/api/server.js";
import { ConfigStore } from "../../src/config/store.js";
import type { ModelEvent, ModelFn, ModelRequest } from "../../src/contracts/model.js";

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "forge-h2-ws-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const value = 1;\n");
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

function auth(token: string, contentType = false): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(contentType ? { "content-type": "application/json" } : {}),
  };
}

test("H2: ordinary bearer cannot register, mutate, switch, or delete workflow roots", async () => {
  const root = workspace();
  const otherRoot = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-h2-data-"));
  const config = new ConfigStore(join(root, ".forge"));
  const other = config.addWorkspace("Other", otherRoot, { allowedPaths: ["src"] });
  const calls = { count: 0 };
  const api = new ForgeApi({ dataDir, workspaceRoot: root, configStore: config, modelFn: quietModel(calls), operatorToken: "h2-operator-token" });
  await api.listen();

  try {
    const headers = auth(api.token, true);
    const before = JSON.stringify(config.getConfig());

    const create = await fetch(`http://127.0.0.1:${api.port}/workspaces`, {
      method: "POST", headers, body: JSON.stringify({ name: "Client Root", path: otherRoot }),
    });
    assert.equal(create.status, 403);

    const forgedSelection = await fetch(`http://127.0.0.1:${api.port}/missions`, {
      method: "POST", headers, body: JSON.stringify({ workspaceId: "ws-client-root", workflow: {
        workflowId: "source-research", version: 1, objective: "read", desiredResult: "brief", sourcePaths: ["src/a.ts"],
      } }),
    });
    assert.equal(forgedSelection.status, 400);

    const mutate = await fetch(`http://127.0.0.1:${api.port}/workspaces/${other.id}`, {
      method: "PUT", headers, body: JSON.stringify({ path: root, allowedPaths: ["."] }),
    });
    assert.equal(mutate.status, 403);

    const switchResponse = await fetch(`http://127.0.0.1:${api.port}/workspaces/switch`, {
      method: "POST", headers, body: JSON.stringify({ workspaceId: other.id }),
    });
    assert.equal(switchResponse.status, 403);

    const remove = await fetch(`http://127.0.0.1:${api.port}/workspaces/${other.id}`, {
      method: "DELETE", headers,
    });
    assert.equal(remove.status, 403);

    assert.equal(JSON.stringify(config.getConfig()), before, "ordinary requests must not mutate the trusted registry");
    assert.equal(calls.count, 0, "rejected workspace requests must not resolve a model");
    const missions = await fetch(`http://127.0.0.1:${api.port}/missions`, { headers });
    assert.deepEqual((await missions.json() as { missions: unknown[] }).missions, [], "rejected workspace requests must not create missions");
  } finally {
    await api.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(otherRoot, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("H2: trusted operator can register roots; ordinary switching cannot grant one to a workflow", async () => {
  const root = workspace();
  const otherRoot = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-h2-data-"));
  const config = new ConfigStore(join(root, ".forge"));
  const calls = { count: 0 };
  const operatorToken = "h2-operator-token";
  const api = new ForgeApi({ dataDir, workspaceRoot: root, configStore: config, modelFn: quietModel(calls), operatorToken });
  await api.listen();

  try {
    const operatorHeaders = auth(operatorToken, true);
    const ordinaryHeaders = auth(api.token, true);
    const activeBeforeSwitch = config.getCurrentWorkspace().path;
    const created = await fetch(`http://127.0.0.1:${api.port}/workspaces`, {
      method: "POST", headers: operatorHeaders, body: JSON.stringify({ name: "Trusted Other", path: otherRoot }),
    });
    assert.equal(created.status, 201);
    const createdWorkspace = (await created.json() as { workspace: { id: string; path: string } }).workspace;
    assert.equal(createdWorkspace.path, otherRoot);

    const ordinarySwitch = await fetch(`http://127.0.0.1:${api.port}/workspaces/switch`, {
      method: "POST", headers: ordinaryHeaders, body: JSON.stringify({ workspaceId: createdWorkspace.id }),
    });
    assert.equal(ordinarySwitch.status, 403);
    assert.equal(config.getCurrentWorkspace().path, activeBeforeSwitch, "ordinary switching must not change the active root");

    const workflow = await fetch(`http://127.0.0.1:${api.port}/missions`, {
      method: "POST", headers: ordinaryHeaders, body: JSON.stringify({ workflow: {
        workflowId: "source-research", version: 1, objective: "read the source", desiredResult: "a brief", sourcePaths: ["src/a.ts"],
      } }),
    });
    assert.equal(workflow.status, 201);
    const { missionId } = await workflow.json() as { missionId: string };
    const records = await fetch(`http://127.0.0.1:${api.port}/missions/${missionId}/records`, { headers: ordinaryHeaders });
    const opened = (await records.json() as { records: Array<{ kind: string; body: { workspace?: { root?: string } } }> }).records
      .find((record) => record.kind === "mission.opened");
    assert.equal(opened?.body.workspace?.root, root, "a rejected switch must not grant another workflow root");
    assert.ok(calls.count >= 1, "the legitimate workflow may resolve the model after workspace checks pass");
  } finally {
    await api.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(otherRoot, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("H2: an existing workflow fails closed after trusted allowedPaths mutation", async () => {
  const root = workspace();
  const dataDir = mkdtempSync(join(tmpdir(), "forge-h2-data-"));
  const config = new ConfigStore(join(root, ".forge"));
  const registered = config.addWorkspace("Bounded", root, { allowedPaths: ["src"] });
  const operatorToken = "h2-operator-token";
  const api = new ForgeApi({ dataDir, workspaceRoot: root, configStore: config, modelFn: quietModel({ count: 0 }), operatorToken });
  await api.listen();

  try {
    const operatorHeaders = auth(operatorToken, true);
    const ordinaryHeaders = auth(api.token, true);
    const created = await fetch(`http://127.0.0.1:${api.port}/missions`, {
      method: "POST", headers: ordinaryHeaders, body: JSON.stringify({ workspaceId: registered.id, workflow: {
        workflowId: "source-research", version: 1, objective: "read the source", desiredResult: "a brief", sourcePaths: ["src/a.ts"],
      } }),
    });
    assert.equal(created.status, 201);
    const { missionId } = await created.json() as { missionId: string };

    const changed = await fetch(`http://127.0.0.1:${api.port}/workspaces/${registered.id}`, {
      method: "PUT", headers: operatorHeaders, body: JSON.stringify({ allowedPaths: ["src", "docs"] }),
    });
    assert.equal(changed.status, 200);
    await api.close();

    const reopenedApi = new ForgeApi({ dataDir, workspaceRoot: root, configStore: config, modelFn: quietModel({ count: 0 }), operatorToken });
    await reopenedApi.listen();
    try {
      const continuation = await fetch(`http://127.0.0.1:${reopenedApi.port}/missions/${missionId}/prompt`, {
        method: "POST", headers: auth(reopenedApi.token, true), body: JSON.stringify({ prompt: "continue" }),
      });
      assert.equal(continuation.status, 500, "historical workflow must not silently adopt changed allowedPaths");
    } finally {
      await reopenedApi.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
