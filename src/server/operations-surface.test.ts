import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createId } from "../core/types.js";
import { createQuackSystem } from "../distributions/swe-system.js";
import { QuackHttpServer } from "./index.js";

async function fixture() {
  const workspaceRoot = join(tmpdir(), createId("quack_ops_workspace"));
  const dataDir = join(tmpdir(), createId("quack_ops_data"));
  await mkdir(workspaceRoot, { recursive: true });
  const system = createQuackSystem({ workspaceRoot, dataDir, permissions: ["workspace.read", "memory.read", "memory.write"] });
  const server = new QuackHttpServer({ system, port: 0, authentication: false });
  await server.start();
  return {
    system,
    server,
    base: server.address().url,
    cleanup: async () => {
      await server.stop();
      await system.events.drain();
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test("GET /skills returns sanitized runtime inventory and package metadata (no functions/executables)", async () => {
  const fx = await fixture();
  try {
    const res = await fetch(`${fx.base}/skills`);
    assert.equal(res.status, 200);
    const body = await res.json() as { skills: Array<Record<string, unknown>>; packages: unknown[]; note: string };
    assert.ok(body.skills.length > 0, "built-in runtime skills are present");
    assert.ok(Array.isArray(body.packages));
    for (const skill of body.skills) {
      assert.equal(typeof skill.id, "string");
      assert.equal(typeof skill.name, "string");
      assert.equal(typeof skill.status, "string");
      assert.equal("execute" in skill, false, "execution function must never cross the wire");
      assert.equal("validate" in skill, false);
    }
    assert.match(body.note, /Development-time Agent Skills/i);
  } finally {
    await fx.cleanup();
  }
});

test("GET /harnesses reports runtime harness registry and separates OpenCode/Pi development harnesses", async () => {
  const fx = await fixture();
  try {
    const res = await fetch(`${fx.base}/harnesses`);
    assert.equal(res.status, 200);
    const body = await res.json() as {
      runtimeHarnesses: Array<{ id: string; name: string; certification: string }>;
      developmentHarnesses: Array<{ id: string; role: string; runtimeConnected: boolean }>;
      note: string;
    };
    assert.ok(Array.isArray(body.runtimeHarnesses));
    assert.ok(body.runtimeHarnesses.some((h) => h.id === "QUACK_NATIVE"), "native runtime harness is registered");
    assert.deepEqual(body.developmentHarnesses.map((h) => h.id), ["opencode", "pi"]);
    assert.ok(body.developmentHarnesses.every((h) => h.runtimeConnected === false));
    assert.match(body.note, /never grant authority/i);
  } finally {
    await fx.cleanup();
  }
});

test("GET /approvals/history returns redacted approval request/decision events", async () => {
  const fx = await fixture();
  try {
    await fx.system.events.emit("approval.requested", {
      id: "approval-test-1",
      prompt: "Run privileged action",
      context: { capability: "permission.workspace.write", reason: "test" },
    }, { actor: "runtime" });
    await fx.system.events.emit("approval.decided", {
      id: "approval-test-1", approved: false, decidedBy: "operator", reason: "denied",
    }, { actor: "operator" });
    const res = await fetch(`${fx.base}/approvals/history`);
    assert.equal(res.status, 200);
    const body = await res.json() as { records: Array<{ type: string; payload: Record<string, unknown> }>; note: string };
    assert.ok(body.records.some((r) => r.type === "approval.requested"));
    assert.ok(body.records.some((r) => r.type === "approval.decided"));
    assert.match(body.note, /redacted/i);
  } finally {
    await fx.cleanup();
  }
});

test("GET /system/status uses canonical provider ids for setup reporting", async () => {
  const fx = await fixture();
  const saved = { base: process.env["QUACK_OLLAMA_BASE_URL"], model: process.env["QUACK_OLLAMA_MODEL"] };
  try {
    delete process.env["QUACK_OLLAMA_BASE_URL"];
    delete process.env["QUACK_OLLAMA_MODEL"];
    const res = await fetch(`${fx.base}/system/status`);
    assert.equal(res.status, 200);
    const body = await res.json() as { setup: { ollama: string }; safety: { loopbackOnly: boolean; authentication: boolean } };
    assert.equal(body.setup.ollama, "NEEDS_SETUP", "no Ollama config => honest NEEDS_SETUP");
    assert.equal(body.safety.loopbackOnly, true);
  } finally {
    if (saved.base !== undefined) process.env["QUACK_OLLAMA_BASE_URL"] = saved.base;
    if (saved.model !== undefined) process.env["QUACK_OLLAMA_MODEL"] = saved.model;
    await fx.cleanup();
  }
});


async function writeSkillPackage(workspaceRoot: string, id: string): Promise<string> {
  const packageRoot = join(workspaceRoot, id);
  await mkdir(join(packageRoot, "tests"), { recursive: true });
  await writeFile(join(packageRoot, "manifest.json"), JSON.stringify({
    id, name: id, version: "1.0.0", description: "Operations surface test package.", author: "QUACK tests",
    trustLevel: "community", requiredCapabilities: ["permission.workspace.read"],
    allowedTools: ["core.workspace.list-files"], inputSchema: { type: "object" }, outputSchema: { type: "object" },
    executionLimits: { timeoutMs: 5000, maxIterations: 1, maxToolCalls: 1, maxRetriesPerStep: 0 },
  }), "utf8");
  await writeFile(join(packageRoot, "workflow.json"), JSON.stringify({
    steps: [{ id: "list", description: "List workspace files.", requiredTools: ["core.workspace.list-files"],
      toolInvocations: [{ toolId: "core.workspace.list-files", input: { path: ".", depth: 1 } }] }],
  }), "utf8");
  await writeFile(join(packageRoot, "README.md"), `# ${id}\n`, "utf8");
  await writeFile(join(packageRoot, "tests", "package.json"), "{\"expect\":\"valid\"}\n", "utf8");
  return packageRoot;
}

test("POST /skills/:id/execute runs only enabled skills through the governed runtime and records history", async () => {
  const fx = await fixture();
  try {
    const pkg = await writeSkillPackage(fx.system.config.workspaceRoot, "ops-package");
    const imported = await fetch(`${fx.base}/skills/import`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: pkg }),
    });
    assert.equal(imported.status, 201);
    // Imported packages start disabled -> invocation must fail closed.
    const beforeEnable = await fetch(`${fx.base}/skills/ops-package/execute`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "list files", pause: false, actor: "operator" }),
    });
    assert.equal(beforeEnable.status, 200);
    const beforeBody = await beforeEnable.json() as { ok: boolean; error: string | null };
    assert.equal(beforeBody.ok, false);
    assert.match(String(beforeBody.error), /lifecycle|not executable/i);

    const enabled = await fetch(`${fx.base}/skills/ops-package/enable`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
    });
    assert.equal(enabled.status, 200);
    const executed = await fetch(`${fx.base}/skills/ops-package/execute`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "list files", parameters: {}, actor: "operator" }),
    });
    assert.equal(executed.status, 200);
    const body = await executed.json() as { ok: boolean; durationMs: number; data: unknown; error: string | null };
    assert.equal(body.ok, true, `expected skill success, got ${JSON.stringify(body)}`);
    assert.equal(typeof body.durationMs, "number");

    const historyRes = await fetch(`${fx.base}/skills/history`);
    assert.equal(historyRes.status, 200);
    const history = await historyRes.json() as { records: Array<{ type: string; payload: any }>; note: string };
    assert.ok(history.records.some((r) => r.type === "skill.started" && r.payload.skillId === "ops-package"));
    assert.ok(history.records.some((r) => r.type === "skill.completed" && r.payload.skillId === "ops-package"));
    assert.match(history.note, /metadata-only/i);

    const missing = await fetch(`${fx.base}/skills/does-not-exist/execute`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal: "x", actor: "operator" }),
    });
    assert.equal(missing.status, 404);
    const invalid = await fetch(`${fx.base}/skills/ops-package/execute`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actor: "operator" }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    await fx.cleanup();
  }
});
