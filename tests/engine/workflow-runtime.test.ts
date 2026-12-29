import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../../src/engine/engine.js";
import { LocalEnvironment } from "../../src/environments/local.js";
import { parseWorkflowIntake } from "../../src/workflows/intake.js";
import { getWorkflowDefinition } from "../../src/workflows/catalog.js";
import { buildWorkflowPrompt } from "../../src/workflows/prompt.js";

test("real workflow dispatch cannot read an unselected junction target after Gate authorization", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-workflow-runtime-"));
  const dataDir = mkdtempSync(join(tmpdir(), "forge-workflow-runtime-data-"));
  const originalRealpath = LocalEnvironment.prototype.realpath;
  let swapped = false;
  let handle: Awaited<ReturnType<Engine["openWorkflowMission"]>> | undefined;
  try {
    mkdirSync(join(root, "src", "selected"), { recursive: true });
    mkdirSync(join(root, "secret"), { recursive: true });
    writeFileSync(join(root, "src", "selected", "inside.ts"), "SELECTED");
    writeFileSync(join(root, "secret", "inside.ts"), "UNSELECTED");

    const intake = await parseWorkflowIntake({
      workflowId: "source-research",
      version: 1,
      objective: "read the selected source",
      desiredResult: "a bounded brief",
      sourcePaths: ["src/selected/inside.ts"],
    }, root);
    const definition = getWorkflowDefinition("source-research", 1);
    const engine = new Engine({
      dataDir,
      workspaceRoot: root,
      modelFn: {
        async *complete() {
          if (!swapped) {
            yield { type: "proposal", proposal: { capability: "search", args: { query: "UNSELECTED", mode: "grep", pathPrefix: "src/selected/inside.ts" } }, meta: { rationale: "read selected source", citations: [] } };
          } else {
            yield { type: "text-delta", text: "done" };
          }
        },
      },
    });
    handle = await engine.openWorkflowMission({
      intake,
      definition,
      prompt: buildWorkflowPrompt(intake, definition),
      beforeHashes: [],
      workspace: { id: "workspace-default", root },
    });

    LocalEnvironment.prototype.realpath = function (path) {
      if (!swapped && String(path) === "src/selected/inside.ts") {
        rmSync(join(root, "src", "selected"), { recursive: true, force: true });
        symlinkSync(join(root, "secret"), join(root, "src", "selected"), "junction");
        swapped = true;
      }
      return originalRealpath.call(this, path);
    };

    await engine.executeMission(handle);
    const allRecords = handle.store.read();
    const observation = allRecords.find((record) => record.kind === "observation.search");
    assert.equal(observation, undefined);
    assert.ok(allRecords.some((record) => record.kind === "engine.error" && String((record.body as { message?: string }).message).includes("path escapes")));
  } finally {
    try { handle?.store.close(); } catch { /* cleanup */ }
    LocalEnvironment.prototype.realpath = originalRealpath;
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
