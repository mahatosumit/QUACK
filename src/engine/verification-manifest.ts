// FORGE F-06 / D4 — Protected verification manifest snapshot & disk-grounded integrity helpers.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { canonicalize } from "../codec/canonicalJson.js";
import type { Argv } from "../contracts/base.js";
import type { ForgeRecord } from "../contracts/records.js";
import { sha256Hex } from "../environments/local.js";

export interface VerificationManifestSnapshot {
  readonly snapshotHash: string;
  readonly testCommand: Argv | null;
  readonly protectedFiles: Readonly<Record<string, string>>;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".forge",
  "dist",
  "coverage",
  "e2e-artifacts",
  "graphify-out",
]);

const PROTECTED_LOCK_OR_MANIFEST_RE =
  /^(?:.+\/)?(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|tsconfig(?:\.[^/]+)?\.json|(?:vitest|jest|playwright|ava|nyc|c8|mocha|karma|cypress)\.config\.[^/]+|\.mocharc(?:\.[^/]+)?|\.c8rc(?:\.[^/]+)?)$/i;

/** Canonicalize a workspace-relative path using POSIX separators (resolving `..`). */
export function canonicalizeWorkspaceRel(rawPath: string): string {
  const slash = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return posix.normalize(slash).replace(/^\.\//, "");
}

/** F-06: canonical test-file classifier. */
export function isCanonicalTestPath(canonPath: string): boolean {
  if (!canonPath || canonPath === "." || canonPath.startsWith("..")) return false;
  return (
    /(^|\/)(tests?|__tests__)(\/|$)/i.test(canonPath)
    || /\.(test|spec)\.[^/]+$/i.test(canonPath)
    || /^tests?\.(c|m)?[jt]sx?$/i.test(canonPath)
  );
}

/** Protected verification inputs (manifests, lockfiles, runner configs, test files). */
export function isProtectedVerificationPath(canonPath: string, extraScriptPaths?: ReadonlySet<string>): boolean {
  if (!canonPath || canonPath === ".") return false;
  if (canonPath.startsWith("..")) return true; // traversal is never treated as benign source change
  if (isCanonicalTestPath(canonPath)) return true;
  if (PROTECTED_LOCK_OR_MANIFEST_RE.test(canonPath)) return true;
  if (extraScriptPaths?.has(canonPath)) return true;
  return false;
}

function collectReferencedScriptPaths(workspaceRoot: string): Set<string> {
  const refs = new Set<string>();
  const pkgPath = join(workspaceRoot, "package.json");
  if (!existsSync(pkgPath)) return refs;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
    const scripts = pkg.scripts;
    if (!scripts || typeof scripts !== "object") return refs;
    for (const [k, v] of Object.entries(scripts)) {
      if (typeof v !== "string") continue;
      if (k !== "test" && !k.startsWith("test:")) continue;
      for (const rawTok of v.split(/\s+/)) {
        const tok = rawTok.replace(/^["']|["']$/g, "");
        if (!tok || tok.startsWith("-") || tok.includes("://")) continue;
        const canon = canonicalizeWorkspaceRel(tok);
        if (!canon || canon.startsWith("..")) continue;
        const abs = resolve(workspaceRoot, canon);
        if (existsSync(abs)) {
          try {
            const st = lstatSync(abs);
            if (!st.isSymbolicLink() && st.isFile()) refs.add(canon);
          } catch {
            /* ignore */
          }
        }
      }
    }
  } catch {
    /* ignore malformed package.json */
  }
  return refs;
}

function walkProtectedWorkspaceFiles(
  workspaceRoot: string,
  extraScriptPaths: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const absRoot = resolve(workspaceRoot);
  if (!existsSync(absRoot)) return out;

  const stack: string[] = [absRoot];
  let visitedDirs = 0;
  while (stack.length > 0 && visitedDirs < 2000) {
    const dir = stack.pop()!;
    visitedDirs++;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const rel = canonicalizeWorkspaceRel(relative(absRoot, full));
        if (isProtectedVerificationPath(rel, extraScriptPaths)) {
          try {
            out[rel] = sha256Hex(new Uint8Array(readFileSync(full)));
          } catch {
            /* unreadable file skipped */
          }
        }
      }
    }
  }
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(out).sort()) sorted[k] = out[k]!;
  return sorted;
}

export function snapshotVerificationManifest(
  workspaceRoot: string,
  testCommand: Argv | null,
): VerificationManifestSnapshot {
  const extraRefs = collectReferencedScriptPaths(workspaceRoot);
  const protectedFiles = walkProtectedWorkspaceFiles(workspaceRoot, extraRefs);
  const snapshotHash = sha256Hex(
    new TextEncoder().encode(canonicalize({ testCommand: testCommand ? [...testCommand] : null, protectedFiles })),
  );
  return { snapshotHash, testCommand, protectedFiles };
}

function globToRegExp(pattern: string): RegExp {
  const norm = canonicalizeWorkspaceRel(pattern);
  const escaped = norm.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr = "^" + escaped.replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*") + "$";
  return new RegExp(regexStr);
}

/** Only explicit governed escalations (never broad base-policy `"**"`) authorize
 *  edits to protected verification manifests/scripts/test files. */
export function isProtectedPathGovernedAuthorized(
  records: readonly ForgeRecord[],
  canonPath: string,
): boolean {
  for (const r of records) {
    if (r.kind !== "grant.issued") continue;
    const grant = (r.body as {
      grant?: {
        issuer?: string;
        capability?: string;
        constraints?: { paths?: string[]; exactPaths?: string[] };
      };
    }).grant;
    if (!grant || grant.issuer !== "escalation" || grant.capability !== "fs") continue;
    const exact = grant.constraints?.exactPaths ?? [];
    if (exact.some((p) => canonicalizeWorkspaceRel(p) === canonPath)) return true;
    const paths = grant.constraints?.paths ?? [];
    for (const pat of paths) {
      const pNorm = canonicalizeWorkspaceRel(pat);
      if (pNorm === "**" || pNorm === "*") continue; // wildcards alone never waive test integrity
      if (globToRegExp(pNorm).test(canonPath)) return true;
    }
  }
  return false;
}

export function evaluateWorkspaceVerificationState(
  records: readonly ForgeRecord[],
  workspaceRoot?: string,
): { changedPaths: string[]; testPaths: string[] } {
  const opened = records.find((r) => r.kind === "mission.opened");
  const snapshot = opened?.kind === "mission.opened"
    ? (opened.body as { verificationManifest?: VerificationManifestSnapshot }).verificationManifest
    : undefined;

  const extraRefs = workspaceRoot ? collectReferencedScriptPaths(workspaceRoot) : new Set<string>();
  if (snapshot?.testCommand) {
    for (const tok of snapshot.testCommand) {
      const canon = canonicalizeWorkspaceRel(String(tok));
      if (canon && !canon.startsWith("..") && !canon.startsWith("-")) extraRefs.add(canon);
    }
  }

  const fsTracker = new Map<string, { firstBeforeHash: string | null; lastAfterHash: string | null; hadRealOp: boolean }>();
  const ledgerViolations = new Set<string>();

  for (const r of records) {
    if (r.kind !== "observation.fs") continue;
    const b = r.body as { op?: string; path?: string; beforeHash?: string | null; afterHash?: string | null };
    if (typeof b.path !== "string" || b.path.length === 0) continue;
    const canon = canonicalizeWorkspaceRel(b.path);
    const op = b.op ?? "write";
    if (op === "read" || op === "stat" || op === "list" || op === "mkdir") continue;

    // Track real mutating ops cleanly (ignore identical no-op writes).
    const before = b.beforeHash ?? null;
    const after = b.afterHash ?? null;
    if (before !== null && after !== null && before === after) continue;

    if (isProtectedVerificationPath(canon, extraRefs) && !isProtectedPathGovernedAuthorized(records, canon)) {
      ledgerViolations.add(canon);
    }

    const existing = fsTracker.get(canon);
    if (!existing) {
      fsTracker.set(canon, { firstBeforeHash: before, lastAfterHash: after, hadRealOp: true });
    } else {
      existing.lastAfterHash = after;
    }
  }

  // Filter changedPaths to net non-protected changes still present / changed on disk.
  const changedPaths: string[] = [];
  for (const [canon, info] of fsTracker.entries()) {
    if (!info.hadRealOp) continue;
    if (isProtectedVerificationPath(canon, extraRefs) && !isProtectedPathGovernedAuthorized(records, canon)) {
      continue;
    }
    if (workspaceRoot) {
      const abs = resolve(workspaceRoot, canon);
      if (existsSync(abs)) {
        try {
          const diskHash = sha256Hex(new Uint8Array(readFileSync(abs)));
          if (info.firstBeforeHash !== null && diskHash === info.firstBeforeHash) {
            // Reverted back to pre-mission content — zero net change.
            continue;
          }
        } catch {
          /* ignore */
        }
      } else if (info.firstBeforeHash === null) {
        // Created then deleted — zero net change.
        continue;
      }
    }
    changedPaths.push(canon);
  }

  // Disk-grounded tamper detection (catches shell, git, post-test mutations).
  if (workspaceRoot && snapshot) {
    const currentProtected = walkProtectedWorkspaceFiles(workspaceRoot, extraRefs);
    const allProtectedKeys = new Set([
      ...Object.keys(snapshot.protectedFiles),
      ...Object.keys(currentProtected),
    ]);
    for (const canon of allProtectedKeys) {
      const expected = snapshot.protectedFiles[canon];
      const actual = currentProtected[canon];
      if (expected !== actual && !isProtectedPathGovernedAuthorized(records, canon)) {
        ledgerViolations.add(canon);
      }
    }
  }

  return { changedPaths, testPaths: [...ledgerViolations].sort() };
}

export function computeVerifiedSourceHash(
  workspaceRoot: string,
  changeManifest: ReadonlyArray<{ kind: string; ref: string; path: string | null }>,
  protectedFiles?: Readonly<Record<string, string>>,
): string {
  const extraRefs = collectReferencedScriptPaths(workspaceRoot);
  const currentProtected = protectedFiles ?? walkProtectedWorkspaceFiles(workspaceRoot, extraRefs);
  return sha256Hex(
    new TextEncoder().encode(canonicalize({
      protectedFiles: currentProtected,
      changeManifest: changeManifest.map((c) => ({ kind: c.kind, ref: c.ref, path: c.path })),
    })),
  );
}
