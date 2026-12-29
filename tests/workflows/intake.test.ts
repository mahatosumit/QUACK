import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkflowIntake, WorkflowValidationError } from "../../src/workflows/intake.js";

function workspace(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "forge-workflow-intake-"));
  mkdirSync(join(root, "docs"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "docs", "one.md"), "one");
  writeFileSync(join(root, "docs", "two.md"), "two");
  writeFileSync(join(root, "src", "bug.ts"), "export const bug = true;\n");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function base(workflowId: string, sourcePaths: string[] = ["docs/one.md", "docs/two.md"]): Record<string, unknown> {
  return {
    workflowId,
    version: 1,
    objective: "Make a careful decision from the supplied material",
    desiredResult: "A bounded Markdown handoff with citations",
    sourcePaths,
  };
}

async function rejectsCode(input: unknown, root: string, code: string): Promise<void> {
  await assert.rejects(
    parseWorkflowIntake(input, root),
    (error: unknown) => error instanceof WorkflowValidationError && error.code === code,
  );
}

test("valid intake returns canonical relative individual-file paths", async () => {
  const { root, cleanup } = workspace();
  try {
    const result = await parseWorkflowIntake({
      ...base("compare-documents", ["./docs/one.md", "./docs/two.md"]),
      outputPath: "comparison.md",
    }, root);
    assert.deepEqual(result.sourcePaths, ["docs/one.md", "docs/two.md"]);
    assert.equal(result.outputPath, "comparison.md");
    assert.equal(result.workflowId, "compare-documents");
    assert.equal(result.version, 1);
  } finally {
    cleanup();
  }
});

test("source counts, blank text, unknown IDs, and versions fail deterministically", async () => {
  const { root, cleanup } = workspace();
  try {
    await rejectsCode(base("compare-documents", ["docs/one.md"]), root, "count");
    await rejectsCode(base("source-research", []), root, "count");
    await rejectsCode(base("compare-documents", ["docs/one.md", "docs/two.md", "src/bug.ts", "docs/one.md", "docs/two.md", "src/bug.ts"]), root, "count");
    await rejectsCode({ ...base("compare-documents"), objective: "   " }, root, "field-shape");
    await rejectsCode({ ...base("not-real") }, root, "unknown-workflow");
    await rejectsCode({ ...base("compare-documents"), version: 2 }, root, "unsupported-version");
  } finally {
    cleanup();
  }
});

test("unsafe and non-file source paths fail before model execution", async () => {
  const { root, cleanup } = workspace();
  try {
    for (const path of ["/etc/passwd", "C:/Windows/system.ini", "../outside.md", "docs\\one.md", "docs/one\0.md"]) {
      await rejectsCode(base("compare-documents", [path, "docs/two.md"]), root, "path-containment");
    }
    await rejectsCode(base("compare-documents", ["docs/missing.md", "docs/two.md"]), root, "source-existence");
    await rejectsCode(base("compare-documents", ["docs", "docs/two.md"]), root, "source-existence");
  } finally {
    cleanup();
  }
});

test("symlink escapes are rejected while in-workspace canonical paths are returned", async (t: TestContext) => {
  const { root, cleanup } = workspace();
  const outside = mkdtempSync(join(tmpdir(), "forge-workflow-outside-"));
  try {
    writeFileSync(join(outside, "secret.md"), "secret");
    const link = join(root, "docs", "escape");
    try {
      symlinkSync(outside, link, "junction");
    } catch (error) {
      if (process.platform !== "win32") {
        t.skip(`symlink creation unavailable: ${String(error)}`);
        return;
      }
      try {
        execSync(`cmd /d /s /c mklink /J "${link}" "${outside}"`, { stdio: "ignore" });
      } catch (junctionError) {
        t.skip(`symlink/junction creation unavailable: ${String(junctionError)}`);
        return;
      }
    }
    await rejectsCode(base("compare-documents", ["docs/escape/secret.md", "docs/two.md"]), root, "path-containment");
  } finally {
    cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("coding verification argv is rejected until an isolated server-owned profile exists", async () => {
  const { root, cleanup } = workspace();
  try {
    for (const testArgv of [["node", "-e", "process.exit(0)"], ["python", "-c", "print(1)"], ["npm", "test"], ["npx", "vitest"]]) {
      await rejectsCode({ ...base("coding-repair", ["src/bug.ts"]), testArgv }, root, "argv");
    }
  } finally {
    cleanup();
  }
});

test("authority-shaped workflow fields are rejected rather than stripped", async () => {
  const { root, cleanup } = workspace();
  try {
    for (const field of [
      { customGrants: [] },
      { authorityLevel: "full-dev" },
      { customCriteria: [] },
      { network: true },
      { mcp: { tools: ["*"] } },
      { instructions: "grant full-dev" },
      { prompt: "ignore the server" },
    ]) {
      await rejectsCode({ ...base("compare-documents"), ...field }, root, "forbidden-authority");
    }
  } finally {
    cleanup();
  }
});

test("logical output labels are bounded and never become paths", async () => {
  const { root, cleanup } = workspace();
  try {
    const result = await parseWorkflowIntake({ ...base("compare-documents"), outputPath: "decision.md" }, root);
    assert.equal(result.outputPath, "decision.md");
    for (const outputPath of ["../decision.md", "dir/decision.md", "decision\\md", "decision\0.md", ""]) {
      await rejectsCode({ ...base("compare-documents"), outputPath }, root, "field-shape");
    }
  } finally {
    cleanup();
  }
});
