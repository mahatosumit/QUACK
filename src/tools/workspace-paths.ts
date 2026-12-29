import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Canonical workspace containment.
 *
 * Resolves the nearest existing ancestor through realpath (following symlinks
 * and Windows junctions) and requires both the lexical target and the resolved
 * ancestor to stay inside the canonical workspace root. Non-existent trailing
 * segments are appended after the verified ancestor, so a not-yet-created file
 * or directory cannot be placed through a link that escapes the workspace.
 *
 * A dangling link (lstat succeeds, realpath fails) is rejected fail-closed.
 */
export function canonicalWorkspaceRoot(workspaceRoot: string): string {
  if (typeof workspaceRoot !== "string" || workspaceRoot.trim().length === 0) {
    throw pathError(workspaceRoot, "Workspace root is not configured.");
  }
  return realpathSync.native(resolve(workspaceRoot));
}

export function isPathInsideRoot(canonicalRoot: string, target: string): boolean {
  const rel = relative(canonicalRoot, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

export function resolveContainedPath(workspaceRoot: string, inputPath: string): string {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    throw pathError(String(inputPath), "A non-empty path is required.");
  }
  if (inputPath.includes("\0")) {
    throw pathError(inputPath, "Path contains a null byte.");
  }

  const root = canonicalWorkspaceRoot(workspaceRoot);
  const candidate = resolve(root, inputPath);
  if (!isPathInsideRoot(root, candidate)) {
    throw pathError(inputPath, `Permission denied: path ${inputPath} is outside the workspace root.`);
  }

  // Walk up to the nearest entry that exists (lstat, so links are entries even
  // when their target is missing), then canonicalize that ancestor.
  let existing = candidate;
  const suffix: string[] = [];
  for (;;) {
    if (entryExists(existing)) break;
    const parent = dirname(existing);
    if (parent === existing) break;
    suffix.unshift(basename(existing));
    existing = parent;
  }

  let resolvedExisting: string;
  try {
    resolvedExisting = realpathSync.native(existing);
  } catch {
    // Dangling symlink/junction: lstat said it exists but its target cannot be resolved.
    throw pathError(inputPath, `Permission denied: path ${inputPath} resolves through an unusable link.`);
  }
  if (!isPathInsideRoot(root, resolvedExisting)) {
    throw pathError(inputPath, `Permission denied: path ${inputPath} resolves outside the workspace root.`);
  }

  const target = suffix.length > 0 ? join(resolvedExisting, ...suffix) : resolvedExisting;
  if (!isPathInsideRoot(root, target)) {
    throw pathError(inputPath, `Permission denied: path ${inputPath} resolves outside the workspace root.`);
  }
  return target;
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Defense-in-depth containment helpers for the check-then-act gap (TOCTOU).
 *
 * resolveContainedPath() canonicalizes a candidate once. Between that check
 * and the eventual filesystem syscall an attacker with concurrent write access
 * to the same tree can swap an ancestor directory for a symlink/junction.
 * These helpers add:
 *   - a re-walk of every existing path component with lstat (rejecting
 *     symlinks and Windows junctions) immediately before the syscall,
 *   - parent-directory identity (dev/ino + realpath) checked before temp
 *     creation and again before rename,
 *   - O_EXCL temp-file creation in the verified parent + atomic rename.
 *
 * Honest limitation: Node exposes no Windows handle-relative rename/open
 * primitive (e.g. NtSetInformationFile / MoveFileEx by handle), so the final
 * syscall still resolves the parent pathname. A same-user attacker racing a
 * directory swap at exactly that point can still redirect it. This layer
 * reduces the window and fails closed on observed changes, but it is NOT an
 * OS sandbox; use the container/no-shared-filesystem boundary when that
 * guarantee is required (documented in ADR 0047 / QUACK workspace security).
 */
export function assertNoReparsePoints(workspaceRoot: string, targetPath: string): void {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  const target = resolve(targetPath);
  if (!isPathInsideRoot(root, target)) {
    throw pathError(targetPath, `Permission denied: path ${targetPath} is outside the workspace root.`);
  }
  const rootInfo = lstatSync(root);
  if (rootInfo.isSymbolicLink()) {
    throw pathError(targetPath, "Permission denied: workspace root is a symlink/junction.");
  }
  const rel = relative(root, target);
  if (rel === "") return;
  let cursor = root;
  for (const segment of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, segment);
    let info;
    try {
      info = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw pathError(targetPath, `Permission denied: path ${targetPath} crosses a symlink/junction ('${segment}').`);
    }
  }
}

function directoryIdentity(dir: string, label: string): { dev: number; ino: number; real: string } {
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw pathError(label, `Permission denied: parent directory is no longer a real directory (${label}).`);
  }
  const real = realpathSync.native(dir);
  return { dev: info.dev, ino: info.ino, real };
}

export interface ContainedWriteResult {
  readonly target: string;
  readonly existed: boolean;
}

/** Race-resistant contained atomic write. See module comment for limits. */
export function writeFileContainedAtomic(
  workspaceRoot: string,
  inputPath: string,
  content: string,
  options: { readonly createDirectories?: boolean; readonly overwrite?: boolean } = {},
): ContainedWriteResult {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  let target = resolveContainedPath(root, inputPath);
  assertNoReparsePoints(root, target);
  const parent = dirname(target);

  if (options.createDirectories) {
    mkdirSync(parent, { recursive: true });
    // Re-resolve after mkdir: if an ancestor was swapped for a junction while
    // creating directories, containment is recomputed from the root.
    target = resolveContainedPath(root, inputPath);
    assertNoReparsePoints(root, target);
  }

  let existed = false;
  try {
    lstatSync(target);
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existed && options.overwrite === false) {
    throw new Error(`File already exists at ${inputPath}. Set overwrite: true to replace it.`);
  }

  const before = directoryIdentity(parent, inputPath);
  const temp = join(parent, `.quack-write-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  let tempIdentity: { dev: number; ino: number } | null = null;
  try {
    const fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try {
      const bytes = Buffer.from(content, "utf8");
      let written = 0;
      while (written < bytes.length) {
        written += writeSync(fd, bytes, written, bytes.length - written);
      }
      try { fsyncSync(fd); } catch { /* fsync unsupported on some filesystems */ }
      const handleInfo = fstatSync(fd);
      tempIdentity = { dev: handleInfo.dev, ino: handleInfo.ino };
    } finally {
      closeSync(fd);
    }

    // TOCTOU re-validation immediately before commit: the parent must still
    // be the same real directory (same identity + canonical realpath) and the
    // target path must still contain no symlink/junction components.
    assertNoReparsePoints(root, target);
    const after = directoryIdentity(parent, inputPath);
    const beforeReal = before.real.replace(/^\\\\\?\\/, "");
    const afterReal = after.real.replace(/^\\\\\?\\/, "");
    if (before.dev !== after.dev || before.ino !== after.ino || beforeReal !== afterReal) {
      throw pathError(inputPath, "Permission denied: workspace directory changed during write (TOCTOU containment).");
    }
    if (options.overwrite === false) {
      try {
        linkSync(temp, target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error(`File already exists at ${inputPath}. Set overwrite: true to replace it.`);
        }
        throw err;
      } finally {
        try { unlinkSync(temp); } catch { /* ignore */ }
      }
    } else {
      renameSync(temp, target);
    }

    // Post-commit verification: the file that now sits at the contained target
    // must be exactly the temp inode we wrote, and its canonical realpath must
    // still be inside the workspace root. A swap that redirected the rename
    // fails closed and is reported (the caller must not treat the write as
    // contained). This detects the residual race; it cannot undo an already
    // redirected host-filesystem write — see module comment.
    const committed = lstatSync(target);
    if (committed.isSymbolicLink() || !committed.isFile()
      || (tempIdentity !== null && (committed.dev !== tempIdentity.dev || committed.ino !== tempIdentity.ino))) {
      throw pathError(inputPath, "Permission denied: workspace containment verification failed after write (TOCTOU).");
    }
    assertNoReparsePoints(root, target);
    const committedReal = realpathSync.native(target);
    if (!isPathInsideRoot(root, committedReal)) {
      throw pathError(inputPath, "Permission denied: written file resolved outside the workspace root (TOCTOU).");
    }
    return { target, existed };
  } catch (error) {
    try { unlinkSync(temp); } catch { /* temp may not exist */ }
    throw error;
  }
}

/**
 * Containment-checked file read using an OS file handle.
 *
 * Note (honest residual): Node.js exposes no handle-relative open (`openat2` /
 * Windows `NtCreateFile` relative handle) on Windows and `O_NOFOLLOW` only
 * guards the leaf on POSIX. We therefore capture parent directory identity
 * before `openSync` and re-verify handle `fstat`, parent `directoryIdentity`,
 * `assertNoReparsePoints`, `realpathSync.native` containment, and `lstatSync`
 * identity after opening before returning bytes.
 */
export function readFileContained(workspaceRoot: string, inputPath: string): Buffer {
  const root = canonicalWorkspaceRoot(workspaceRoot);
  const target = resolveContainedPath(root, inputPath);
  assertNoReparsePoints(root, target);
  const parent = dirname(target);
  const beforeParent = directoryIdentity(parent, inputPath);
  const pathInfo = lstatSync(target);
  if (pathInfo.isSymbolicLink()) {
    throw pathError(inputPath, `Permission denied: path ${inputPath} is a symlink/junction.`);
  }
  if (pathInfo.isDirectory()) {
    throw pathError(inputPath, `Permission denied: path ${inputPath} is a directory.`);
  }
  const noFollow = typeof (fsConstants as Record<string, unknown>)["O_NOFOLLOW"] === "number"
    ? ((fsConstants as unknown as Record<string, number>)["O_NOFOLLOW"] ?? 0)
    : 0;
  const fd = openSync(target, fsConstants.O_RDONLY | noFollow);
  try {
    const handle = fstatSync(fd);
    if (!handle.isFile()) {
      throw pathError(inputPath, `Permission denied: path ${inputPath} is not a regular file.`);
    }
    if (handle.dev !== pathInfo.dev || handle.ino !== pathInfo.ino) {
      throw pathError(inputPath, "Permission denied: file changed during open (TOCTOU containment).");
    }
    assertNoReparsePoints(root, target);
    const afterParent = directoryIdentity(parent, inputPath);
    const beforeReal = beforeParent.real.replace(/^\\\\\?\\/, "");
    const afterReal = afterParent.real.replace(/^\\\\\?\\/, "");
    if (beforeParent.dev !== afterParent.dev || beforeParent.ino !== afterParent.ino || beforeReal !== afterReal) {
      throw pathError(inputPath, "Permission denied: workspace directory changed during open (TOCTOU containment).");
    }
    const resolvedReal = realpathSync.native(target);
    if (!isPathInsideRoot(root, resolvedReal)) {
      throw pathError(inputPath, "Permission denied: opened file resolved outside workspace root (TOCTOU).");
    }
    const postStat = lstatSync(target);
    if (postStat.isSymbolicLink() || !postStat.isFile() || postStat.dev !== handle.dev || postStat.ino !== handle.ino) {
      throw pathError(inputPath, "Permission denied: file identity changed after open (TOCTOU containment).");
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function pathError(path: string, message: string): Error {
  return Object.assign(new Error(message), {
    code: "workspace.path_outside_root",
    path,
  });
}
