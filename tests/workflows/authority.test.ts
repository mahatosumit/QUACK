import type { Sha256Hex } from "../../src/contracts/index.js";
import type { MissionId, GrantId } from "../../src/contracts/index.js";
import type { WorkspacePath } from "../../src/contracts/index.js";
import test from "node:test";
import assert from "node:assert/strict";
import { deriveWorkflowEnvelope } from "../../src/workflows/catalog.js";
import { getWorkflowDefinition } from "../../src/workflows/catalog.js";
import { evaluateProposal, type GateOptions } from "../../src/gate/gate.js";
import type { Grant } from "../../src/contracts/index.js";
import type { WorkflowIntake } from "../../src/workflows/intake.js";
import { parseBody } from "../../src/contracts/records.js";

function intake(workflowId: WorkflowIntake["workflowId"], extra: Partial<WorkflowIntake> = {}): WorkflowIntake {
  return {
    workflowId,
    version: 1,
    objective: "resolve the supplied task",
    desiredResult: "a bounded Markdown result",
    sourcePaths: ["src/a.ts"],
    ...extra,
  };
}

function grant(partial: Partial<Grant>): Grant {
  return {
    id: ("grt_01HZZ000000000000000000000") as GrantId,
    missionId: ("mis_01HZZ000000000000000000000") as MissionId,
    capability: "search",
    constraints: {},
    expiresAt: null,
    issuer: "envelope",
    parentGrantId: null,
    ...partial,
  };
}

function gateOptions(grants: Grant[]): GateOptions {
  return {
    grants,
    resolvePath: { resolveReal: (path) => path },
  };
}

test("workflow envelopes exclude generic authority and constrain selected sources", () => {
  const definition = getWorkflowDefinition("compare-documents", 1);
  const envelope = deriveWorkflowEnvelope(intake("compare-documents", { sourcePaths: ["src/a.ts", "docs/b.md"] }), definition);

  assert.deepEqual(envelope.map((grant) => grant.capability), ["search", "doc_parse", "artifact"]);
  assert.deepEqual(envelope[0]!.constraints.exactPaths, ["src/a.ts", "docs/b.md"]);
  assert.deepEqual(envelope[1]!.constraints.exactPaths, ["src/a.ts", "docs/b.md"]);
});

test("coding workflow grants exact test argv and must-exist source hashes", () => {
  const definition = getWorkflowDefinition("coding-repair", 1);
  const envelope = deriveWorkflowEnvelope(
    intake("coding-repair", { sourcePaths: ["src/a.ts"] }),
    definition,
    [{ path: "src/a.ts", sha256: "a".repeat(64) }],
  );

  assert.deepEqual(envelope.map((grant) => grant.capability), ["search", "fs", "artifact"]);
  assert.deepEqual(envelope.find((grant) => grant.capability === "fs")?.constraints.mustExistHashes, [
    { path: "src/a.ts", sha256: "a".repeat(64) },
  ]);
  assert.equal(envelope.find((grant) => grant.capability === "shell"), undefined);
  assert.equal(envelope.some((grant) => ["http", "web_search", "web_fetch", "mcp_call"].includes(grant.capability)), false);
});

test("workflow search grants require an in-scope selected path prefix", () => {
  const g = grant({ capability: "search", constraints: { exactPaths: [("src/a.ts") as WorkspacePath] } });
  const selected = evaluateProposal(
    { capability: "search", args: { query: "needle", mode: "grep", pathPrefix: "src/a.ts" } },
    { rationale: "read selected source", citations: [] },
    gateOptions([g]),
  );
  assert.equal(selected.type, "allow");

  const missing = evaluateProposal(
    { capability: "search", args: { query: "needle", mode: "grep" } },
    { rationale: "read workspace", citations: [] },
    gateOptions([g]),
  );
  assert.notEqual(missing.type, "allow");

  const outside = evaluateProposal(
    { capability: "search", args: { query: "needle", mode: "grep", pathPrefix: "docs/b.md" } },
    { rationale: "read outside selected source", citations: [] },
    gateOptions([g]),
  );
  assert.notEqual(outside.type, "allow");
});

test("generic search grants without path constraints keep workspace-wide behavior", () => {
  const result = evaluateProposal(
    { capability: "search", args: { query: "needle", mode: "grep" } },
    { rationale: "generic search", citations: [] },
    gateOptions([grant({ capability: "search", constraints: {} })]),
  );
  assert.equal(result.type, "allow");

  const scoped = evaluateProposal(
    { capability: "search", args: { query: "needle", mode: "grep", pathPrefix: "src/a.ts" } },
    { rationale: "generic scoped search", citations: [] },
    gateOptions([grant({ capability: "search", constraints: {} })]),
  );
  assert.equal(scoped.type, "allow");
});

test("coding fs grants require the server-captured before hash", () => {
  const g = grant({
    capability: "fs",
    constraints: {
      paths: [("src/a.ts") as WorkspacePath],
      mustExistHashes: [{ path: "src/a.ts" as WorkspacePath, sha256: "a".repeat(64) as Sha256Hex }],
    },
  });
  const approved = evaluateProposal(
    { capability: "fs", args: { op: "write", path: "src/a.ts", contentRef: "b".repeat(64), expectedBeforeHash: "a".repeat(64) } },
    { rationale: "apply bounded repair", citations: [] },
    gateOptions([g]),
  );
  assert.equal(approved.type, "allow");

  const forged = evaluateProposal(
    { capability: "fs", args: { op: "write", path: "src/a.ts", contentRef: "b".repeat(64) } },
    { rationale: "omit CAS", citations: [] },
    gateOptions([g]),
  );
  assert.notEqual(forged.type, "allow");
});

test("literal wildcard filenames cannot widen exact workflow path grants", () => {
  const g = grant({ capability: "search", constraints: { exactPaths: [("src/a*") as WorkspacePath] } });
  const result = evaluateProposal(
    { capability: "search", args: { query: "secret", mode: "grep", pathPrefix: "src/attacker.ts" } },
    { rationale: "read an unselected sibling", citations: [] },
    gateOptions([g]),
  );
  assert.notEqual(result.type, "allow");
});

test("persisted workflow metadata rejects non-canonical paths and workflow-incompatible fields", () => {
  assert.throws(() => parseBody("mission.opened", {
    intent: "read",
    goalSpec: { summary: "read", proposedCriteria: [] },
    workflow: {
      id: "source-research",
      version: 1,
      objective: "read",
      desiredResult: "brief",
      sourcePaths: ["../secret"],
    },
  }));
});

test("coding workflow has no model-controlled shell or working-directory authority", () => {
  const definition = getWorkflowDefinition("coding-repair", 1);
  const envelope = deriveWorkflowEnvelope(intake("coding-repair"), definition);
  const result = evaluateProposal(
    { capability: "shell", args: { argv: ["node", "--version"], cwd: "src" } },
    { rationale: "run verification from a subdirectory", citations: [] },
    gateOptions(envelope.map((spec, index) => grant({ id: (`grt_01HZZ00000000000000000000${index}`) as import("../../src/contracts/index.js").GrantId, capability: spec.capability, constraints: spec.constraints }))),
  );
  assert.notEqual(result.type, "allow");
});
