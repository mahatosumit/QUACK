/**
 * TOCTOU containment regression tests for QUACK workspace writes.
 *
 * The workspace layer uses canonical resolution + lstat re-walk + parent
 * identity verification + O_EXCL temp file + atomic rename. These tests cover
 * the adversarial conditions it claims to detect and the honest residual
 * limitation documented in workspace-paths.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoReparsePoints,
  readFileContained,
  resolveContainedPath,
  writeFileContainedAtomic,
} from "../tools/workspace-paths.js";

function tempWorkspace() {
  const base = mkdtempSync(join(tmpdir(), "quack-toc-"));
  const workspace = join(base, "workspace");
  const outside = join(base, "outside");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return { base, workspace, outside, cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

test("TOCTOU: parent replaced with a junction after resolution is re-rejected before write", () => {
  const dirs = tempWorkspace();
  try {
    mkdirSync(join(dirs.workspace, "safe"));
    // Step 1: a legitimate resolution succeeds.
    const resolved = resolveContainedPath(dirs.workspace, "safe/target.txt");
    assert.ok(resolved.startsWith(dirs.workspace));
    // Step 2: the ancestor is swapped for an escaping junction.
    rmSync(join(dirs.workspace, "safe"), { recursive: true, force: true });
    symlinkSync(dirs.outside, join(dirs.workspace, "safe"), process.platform === "win32" ? "junction" : "dir");
    // Step 3: the write path must re-validate and refuse; nothing lands outside.
    assert.throws(
      () => writeFileContainedAtomic(dirs.workspace, "safe/target.txt", "escaped"),
      /outside the workspace root|crosses a symlink|unusable link/,
    );
    assert.equal(existsSync(join(dirs.outside, "target.txt")), false);
  } finally {
    dirs.cleanup();
  }
});

test("TOCTOU: assertNoReparsePoints rejects junction components and allows real nested paths", () => {
  const dirs = tempWorkspace();
  try {
    mkdirSync(join(dirs.workspace, "real", "nested"), { recursive: true });
    writeFileSync(join(dirs.workspace, "real", "nested", "ok.txt"), "ok");
    assert.doesNotThrow(() => assertNoReparsePoints(dirs.workspace, join(dirs.workspace, "real", "nested", "ok.txt")));
    symlinkSync(dirs.outside, join(dirs.workspace, "jump"), process.platform === "win32" ? "junction" : "dir");
    assert.throws(
      () => assertNoReparsePoints(dirs.workspace, join(dirs.workspace, "jump", "x.txt")),
      /crosses a symlink\/junction/,
    );
  } finally {
    dirs.cleanup();
  }
});

test("TOCTOU: writeFileContainedAtomic writes atomically and leaves no temp files", () => {
  const dirs = tempWorkspace();
  try {
    mkdirSync(join(dirs.workspace, "nested"));
    const first = writeFileContainedAtomic(dirs.workspace, "nested/a.txt", "one");
    assert.equal(first.existed, false);
    assert.equal(readFileSync(join(dirs.workspace, "nested", "a.txt"), "utf8"), "one");
    const second = writeFileContainedAtomic(dirs.workspace, "nested/a.txt", "two", { overwrite: true });
    assert.equal(second.existed, true);
    assert.equal(readFileSync(join(dirs.workspace, "nested", "a.txt"), "utf8"), "two");
    assert.throws(
      () => writeFileContainedAtomic(dirs.workspace, "nested/a.txt", "three", { overwrite: false }),
      /File already exists/,
    );
    assert.equal(readFileSync(join(dirs.workspace, "nested", "a.txt"), "utf8"), "two");
    assert.equal(readdirSync(join(dirs.workspace, "nested")).filter((n) => n.endsWith(".tmp")).length, 0);
  } finally {
    dirs.cleanup();
  }
});

test("TOCTOU: failed write (target is a directory) cleans its temp file and preserves target", () => {
  const dirs = tempWorkspace();
  try {
    mkdirSync(join(dirs.workspace, "target-dir"));
    assert.throws(() => writeFileContainedAtomic(dirs.workspace, "target-dir", "cannot"));
    assert.equal(existsSync(join(dirs.workspace, "target-dir")), true);
    assert.equal(readdirSync(dirs.workspace).filter((n) => n.endsWith(".tmp")).length, 0);
  } finally {
    dirs.cleanup();
  }
});

test("TOCTOU: concurrent writes to distinct contained files all succeed without temp leftovers", async () => {
  const dirs = tempWorkspace();
  try {
    mkdirSync(join(dirs.workspace, "batch"));
    await Promise.all(
      Array.from({ length: 24 }, async (_, i) => {
        writeFileContainedAtomic(dirs.workspace, `batch/f${i}.txt`, `payload-${i}`);
      }),
    );
    for (let i = 0; i < 24; i++) {
      assert.equal(readFileSync(join(dirs.workspace, "batch", `f${i}.txt`), "utf8"), `payload-${i}`);
    }
    assert.equal(readdirSync(join(dirs.workspace, "batch")).filter((n) => n.endsWith(".tmp")).length, 0);
  } finally {
    dirs.cleanup();
  }
});

test("TOCTOU: readFileContained rejects junction escapes and reads real files", () => {
  const dirs = tempWorkspace();
  try {
    writeFileSync(join(dirs.workspace, "ok.txt"), "hello");
    assert.equal(readFileContained(dirs.workspace, "ok.txt").toString("utf8"), "hello");
    writeFileSync(join(dirs.outside, "secret.txt"), "secret");
    symlinkSync(dirs.outside, join(dirs.workspace, "escape"), process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => readFileContained(dirs.workspace, "escape/secret.txt"), /outside the workspace root/);
  } finally {
    dirs.cleanup();
  }
});

test("TOCTOU: dangling junction parent is rejected fail-closed", () => {
  const dirs = tempWorkspace();
  try {
    const missing = join(dirs.base, "does-not-exist-outside");
    symlinkSync(missing, join(dirs.workspace, "dangling"), process.platform === "win32" ? "junction" : "dir");
    assert.throws(
      () => writeFileContainedAtomic(dirs.workspace, "dangling/file.txt", "x"),
      /outside the workspace root|unusable link|crosses a symlink/,
    );
  } finally {
    dirs.cleanup();
  }
});

test("TOCTOU: nested in-workspace junction parent is rejected even when target stays inside root", () => {
  const dirs = tempWorkspace();
  try {
    mkdirSync(join(dirs.workspace, "real"), { recursive: true });
    symlinkSync(join(dirs.workspace, "real"), join(dirs.workspace, "alias"), process.platform === "win32" ? "junction" : "dir");
    // resolveContainedPath canonicalizes safe in-root links; the atomic write
    // helper explicitly rejects any reparse-point component on the submitted path.
    const resolved = resolveContainedPath(dirs.workspace, "alias/file.txt");
    assert.ok(resolved.startsWith(dirs.workspace));
    assert.throws(
      () => assertNoReparsePoints(dirs.workspace, join(dirs.workspace, "alias", "file.txt")),
      /crosses a symlink\/junction/,
    );
  } finally {
    dirs.cleanup();
  }
});
