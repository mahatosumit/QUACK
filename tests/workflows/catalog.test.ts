import test from "node:test";
import assert from "node:assert/strict";
import {
  WORKFLOW_IDS,
  WORKFLOW_VERSION,
  getWorkflowDefinition,
  type WorkflowId,
  WorkflowValidationError,
} from "../../src/workflows/catalog.js";

test("workflow catalog exposes the three stable v1 definitions", () => {
  assert.deepEqual(WORKFLOW_IDS, ["compare-documents", "coding-repair", "source-research"]);
  assert.equal(WORKFLOW_VERSION, 1);

  const expectations: Array<[WorkflowId, number, number]> = [
    ["compare-documents", 2, 5],
    ["coding-repair", 0, 8],
    ["source-research", 1, 10],
  ];

  for (const [id, minSources, maxSources] of expectations) {
    const definition = getWorkflowDefinition(id, 1);
    assert.equal(definition.id, id);
    assert.equal(definition.version, 1);
    assert.equal(definition.minSourcePaths, minSources);
    assert.equal(definition.maxSourcePaths, maxSources);
    assert.equal(definition.outputFormat, "markdown");
    assert.ok(definition.outputInstructions.length > 20);
    assert.ok(definition.fields.every((field) => field.description.length > 0));
  }
});

test("workflow definitions contain no authority-shaped policy fields", () => {
  for (const id of WORKFLOW_IDS) {
    const definition = getWorkflowDefinition(id, WORKFLOW_VERSION);
    const serialized = JSON.stringify(definition).toLowerCase();
    assert.equal(/grant|authority|network|mcp/.test(serialized), false, id);
  }
});

test("unknown workflow IDs and versions fail with typed stable errors", () => {
  assert.throws(
    () => getWorkflowDefinition("unknown-workflow" as WorkflowId, 1),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "unknown-workflow",
  );
  assert.throws(
    () => getWorkflowDefinition("compare-documents", 2),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === "unsupported-version",
  );
});
