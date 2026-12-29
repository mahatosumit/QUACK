/**
 * Governance regression tests for agent file writes.
 *
 * These tests exercise the real orchestrator/broker and the real filesystem
 * executor (no stub executor): workspace.write must require explicit approval
 * on every call, and the executor must refuse every path escape.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentOrchestrator, createAgentBroker } from "./orchestrator.js";
import { IAgentModelClient, ModelResponse } from "./model-client.js";
import { PermissionBackedCapabilityBroker } from "../security/capability-broker.js";
import { RiskAwareApprovalPolicy } from "../security/approval-controller.js";
import { createWorkspaceToolExecutor } from "./workspace-tool-executor.js";
import { WorkspaceWriteFileTool } from "../tools/workspace-write.js";

class ScriptedModelClient implements IAgentModelClient {
  private _queue: ModelResponse[];
  constructor(script: ModelResponse[]) { this._queue = [...script]; }
  async generate(): Promise<ModelResponse> {
    const item = this._queue.shift();
    if (!item) throw new Error("ScriptedModelClient exhausted script");
    return item;
  }
}

const finish = (text: string): ModelResponse => ({
  text, tokensUsed: { input: 10, output: 5, total: 15 }, finishReason: "stop",
});

const callTool = (toolName: string, parameters: Record<string, unknown>): ModelResponse => ({
  text: `calling ${toolName}`,
  toolIntents: [{ intentId: `i_${Math.random().toString(36).slice(2)}`, toolName, parameters }],
  tokensUsed: { input: 10, output: 5, total: 15 },
  finishReason: "tool_call",
});

function tempWorkspace() {
  const base = mkdtempSync(join(tmpdir(), "quack-agent-gov-"));
  const workspace = join(base, "workspace");
  const outside = join(base, "outside");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return { base, workspace, outside, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function approvingBroker(approver: { requestApproval(prompt: string, context: Record<string, unknown>): Promise<boolean> }) {
  return new PermissionBackedCapabilityBroker(
    new RiskAwareApprovalPolicy(
      ["workspace.read", "workspace.write"],
      approver,
      { autoApproveLow: true },
    ),
  );
}

test("approved write inside workspace executes and records approval", async () => {
  const dirs = tempWorkspace();
  try {
    let approvals = 0;
    const broker = approvingBroker({ async requestApproval(prompt) { approvals += 1; assert.match(prompt, /workspace\.write/); return true; } });
    mkdirSync(join(dirs.workspace, "nested"));
    const events: string[] = [];
    const orch = new AgentOrchestrator({
      workspaceRoot: dirs.workspace,
      modelClient: new ScriptedModelClient([callTool("write_file", { path: "nested/ok.txt", content: "approved" }), finish("done")]),
      broker,
      toolExecutor: createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace }),
    });
    orch.subscribe((ev) => { events.push(ev.type); });
    const result = await orch.executeObjective("write the approved file");
    assert.equal(approvals, 1);
    assert.equal(readFileSync(join(dirs.workspace, "nested", "ok.txt"), "utf8"), "approved");
    assert.equal(result.success, true);
    assert.equal(result.iterations[0]!.capabilityDecision?.granted, true);
    assert.equal(result.iterations[0]!.toolResult?.status, "SUCCESS");
    assert.ok(events.includes("agent:capability_requested"));
    assert.ok(events.includes("agent:capability_decided"));
    assert.ok(events.includes("agent:tool_executing"));
    assert.ok(events.includes("agent:tool_result"));
  } finally { dirs.cleanup(); }
});

test("unapproved write inside workspace is blocked before the executor", async () => {
  const dirs = tempWorkspace();
  try {
    const executed: string[] = [];
    let approvals = 0;
    // Default broker (no approver wired) must fail closed.
    const orch = new AgentOrchestrator({
      workspaceRoot: dirs.workspace,
      modelClient: new ScriptedModelClient([callTool("write_file", { path: "blocked.txt", content: "no" })]),
      toolExecutor: async (toolName) => { executed.push(toolName); return { ok: true }; },
    });
    orch.subscribe((ev) => { if (ev.type === "agent:capability_decided") approvals += 1; });
    const result = await orch.executeObjective("write without approval");
    assert.equal(executed.length, 0);
    assert.equal(existsSync(join(dirs.workspace, "blocked.txt")), false);
    assert.equal(result.state, "AWAITING_APPROVAL");
    assert.equal(result.success, false);
    assert.equal(result.iterations[0]!.capabilityDecision?.granted, false);
    assert.equal(result.iterations[0]!.toolResult?.status, "APPROVAL_REQUIRED");
    assert.equal(approvals, 1);
  } finally { dirs.cleanup(); }
});

test("explicit approver denial blocks the write and records the rejection", async () => {
  const dirs = tempWorkspace();
  try {
    let approvals = 0;
    const broker = approvingBroker({ async requestApproval() { approvals += 1; return false; } });
    const orch = new AgentOrchestrator({
      workspaceRoot: dirs.workspace,
      broker,
      modelClient: new ScriptedModelClient([
        callTool("write_file", { path: "denied.txt", content: "no" }),
        callTool("write_file", { path: "denied.txt", content: "no" }),
        callTool("write_file", { path: "denied.txt", content: "no" }),
        finish("done"),
      ]),
      toolExecutor: createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace }),
    });
    const result = await orch.executeObjective("write denied file");
    assert.ok(approvals >= 1);
    assert.equal(existsSync(join(dirs.workspace, "denied.txt")), false);
    assert.equal(result.success, false);
    const first = result.iterations[0]!;
    assert.equal(first.capabilityDecision?.granted, false);
    assert.notEqual(first.toolResult?.status, "SUCCESS");
  } finally { dirs.cleanup(); }
});

test("stale or revoked approval is not reused: every write asks again", async () => {
  const dirs = tempWorkspace();
  try {
    let calls = 0;
    const broker = approvingBroker({ async requestApproval() { calls += 1; return calls === 1; } });
    const first = new AgentOrchestrator({
      workspaceRoot: dirs.workspace,
      broker,
      modelClient: new ScriptedModelClient([callTool("write_file", { path: "first.txt", content: "one" }), finish("done")]),
      toolExecutor: createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace }),
    });
    const r1 = await first.executeObjective("first write");
    assert.equal(r1.success, true);
    assert.equal(readFileSync(join(dirs.workspace, "first.txt"), "utf8"), "one");

    const second = new AgentOrchestrator({
      workspaceRoot: dirs.workspace,
      broker,
      modelClient: new ScriptedModelClient([
        callTool("write_file", { path: "second.txt", content: "two" }),
        callTool("write_file", { path: "second.txt", content: "two" }),
        finish("done"),
      ]),
      toolExecutor: createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace }),
    });
    const r2 = await second.executeObjective("second write after revocation");
    assert.equal(calls, 2);
    assert.equal(existsSync(join(dirs.workspace, "second.txt")), false);
    assert.equal(r2.success, false);
    assert.equal(r2.iterations[0]!.capabilityDecision?.granted, false);
  } finally { dirs.cleanup(); }
});

test("executor refuses parent traversal and nested directory escapes", async () => {
  const dirs = tempWorkspace();
  try {
    const executor = createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace });
    mkdirSync(join(dirs.workspace, "a", "b"), { recursive: true });
    for (const path of ["../escape.txt", "a/../../escape.txt", "a/b/../../../escape.txt", "a/b/../../../../escape.txt"]) {
      await assert.rejects(
        () => executor("write_file", { path, content: "escaped" }, { agentId: "t", workspaceRoot: dirs.workspace }),
        /outside the workspace root|unusable link/,
        path,
      );
    }
    assert.equal(existsSync(join(dirs.base, "escape.txt")), false);
    assert.equal(existsSync(join(dirs.workspace, "..", "escape.txt")), false);
  } finally { dirs.cleanup(); }
});

test("executor refuses absolute-path escapes", async () => {
  const dirs = tempWorkspace();
  try {
    const executor = createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace });
    const absolute = join(dirs.outside, "absolute.txt");
    await assert.rejects(
      () => executor("write_file", { path: absolute, content: "escaped" }, { agentId: "t", workspaceRoot: dirs.workspace }),
      /outside the workspace root/,
    );
    assert.equal(existsSync(absolute), false);
  } finally { dirs.cleanup(); }
});

test("executor refuses directory-link (symlink/junction) escapes for new and existing files", async () => {
  const dirs = tempWorkspace();
  try {
    const executor = createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace });
    const link = join(dirs.workspace, "linked-outside");
    // A junction is a directory symlink on Windows and works without admin rights.
    symlinkSync(dirs.outside, link, process.platform === "win32" ? "junction" : "dir");

    await assert.rejects(
      () => executor("write_file", { path: "linked-outside/evil.txt", content: "escaped" }, { agentId: "t", workspaceRoot: dirs.workspace }),
      /resolves outside the workspace root/,
    );
    assert.equal(existsSync(join(dirs.outside, "evil.txt")), false);

    // The governed WorkspaceWriteFileTool shares the same canonical resolver.
    const tool = new WorkspaceWriteFileTool({ workspaceRoot: dirs.workspace });
    await assert.rejects(
      () => tool.execute({ path: "linked-outside/tool-evil.txt", content: "escaped" }, { taskId: "t", actor: "t" }),
      /resolves outside the workspace root/,
    );
    assert.equal(existsSync(join(dirs.outside, "tool-evil.txt")), false);

    // Leaf file symlink, where the OS grants symlink privilege.
    const leafTarget = join(dirs.outside, "leaf-target.txt");
    writeFileSync(leafTarget, "original");
    const leafLink = join(dirs.workspace, "leaf-link.txt");
    try {
      symlinkSync(leafTarget, leafLink, "file");
      await assert.rejects(
        () => executor("write_file", { path: "leaf-link.txt", content: "escaped" }, { agentId: "t", workspaceRoot: dirs.workspace }),
        /resolves outside the workspace root/,
      );
      assert.equal(readFileSync(leafTarget, "utf8"), "original");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // Windows without symlink privilege: junction coverage above still applies.
    }
  } finally { dirs.cleanup(); }
});

test("approved write through the orchestrator still cannot escape the workspace", async () => {
  const dirs = tempWorkspace();
  try {
    let approvals = 0;
    const broker = approvingBroker({ async requestApproval() { approvals += 1; return true; } });
    const orch = new AgentOrchestrator({
      workspaceRoot: dirs.workspace,
      broker,
      modelClient: new ScriptedModelClient([
        callTool("write_file", { path: "../approved-escape.txt", content: "escaped" }),
        callTool("write_file", { path: "../approved-escape.txt", content: "escaped" }),
        finish("done"),
      ]),
      toolExecutor: createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace }),
    });
    const result = await orch.executeObjective("approved but escaping write");
    assert.ok(approvals >= 1);
    assert.equal(existsSync(join(dirs.base, "approved-escape.txt")), false);
    assert.equal(result.success, false);
    assert.notEqual(result.iterations[0]!.toolResult?.status, "SUCCESS");
  } finally { dirs.cleanup(); }
});

test("failed write after approval leaves the target intact, cleans temp files, and reports failure", async () => {
  const dirs = tempWorkspace();
  try {
    const executor = createWorkspaceToolExecutor({ workspaceRoot: dirs.workspace });
    // Target is an existing directory: rename cannot replace it.
    const targetDir = join(dirs.workspace, "is-a-directory");
    mkdirSync(targetDir);
    await assert.rejects(
      () => executor("write_file", { path: "is-a-directory", content: "cannot" }, { agentId: "t", workspaceRoot: dirs.workspace }),
    );
    assert.equal(existsSync(targetDir), true);
    assert.equal(readdirSync(dirs.workspace).filter((name) => name.endsWith(".tmp")).length, 0);

    // Parent is a regular file: path cannot be created, file stays intact.
    writeFileSync(join(dirs.workspace, "blocker"), "original");
    await assert.rejects(
      () => executor("write_file", { path: "blocker/child.txt", content: "cannot" }, { agentId: "t", workspaceRoot: dirs.workspace }),
    );
    assert.equal(readFileSync(join(dirs.workspace, "blocker"), "utf8"), "original");
    assert.equal(readdirSync(dirs.workspace).filter((name) => name.endsWith(".tmp")).length, 0);

    // Existing read-only file: write must fail, original content survives (no partial write).
    const readonly = join(dirs.workspace, "readonly.txt");
    writeFileSync(readonly, "original");
    chmodSync(readonly, 0o444);
    let failed = false;
    try {
      await executor("write_file", { path: "readonly.txt", content: "overwritten" }, { agentId: "t", workspaceRoot: dirs.workspace });
    } catch { failed = true; }
    try { chmodSync(readonly, 0o666); } catch { /* ignore */ }
    if (process.platform === "win32" || process.getuid?.() !== 0) {
      assert.equal(failed, true);
      assert.equal(readFileSync(readonly, "utf8"), "original");
    }
  } finally { dirs.cleanup(); }
});

test("createAgentBroker requires approval for workspace.write even inside the workspace", async () => {
  const dirs = tempWorkspace();
  try {
    let approvals = 0;
    const broker = createAgentBroker({ async requestApproval() { approvals += 1; return true; } });
    const decision = await broker.resolve({
      id: "req_1", actor: "agent", capabilityId: "permission.workspace.write", permission: "workspace.write",
      toolId: "write_file", action: "REVERSIBLE_CHANGE",
      resource: { kind: "workspace" }, reason: "test write",
    });
    assert.equal(decision.granted, true);
    assert.equal(approvals, 1);
    assert.equal(decision.outcome, "ALLOW");

    const noApprover = createAgentBroker(undefined);
    const denied = await noApprover.resolve({
      id: "req_2", actor: "agent", capabilityId: "permission.workspace.write", permission: "workspace.write",
      toolId: "write_file", action: "REVERSIBLE_CHANGE",
      resource: { kind: "workspace" }, reason: "test write",
    });
    assert.equal(denied.granted, false);
    assert.equal(denied.outcome, "REQUIRE_APPROVAL");
    assert.equal(existsSync(join(dirs.workspace, "a.txt")), false);
  } finally { dirs.cleanup(); }
});
