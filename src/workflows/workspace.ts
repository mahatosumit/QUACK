import { isAbsolute, relative, resolve } from "node:path";
import { matchPath } from "../gate/pathMatch.js";

export interface WorkflowWorkspaceIdentity {
  readonly id: string;
  readonly root: string;
  readonly allowedPaths?: readonly string[];
}

export function normalizeWorkspacePattern(root: string, pattern: string): string | null {
  const raw = pattern.replaceAll("\\", "/");
  const absolute = isAbsolute(raw) ? raw : resolve(root, raw);
  const rel = relative(resolve(root), absolute).replaceAll("\\", "/");
  if (rel === "" || rel.startsWith("../") || rel === ".." || isAbsolute(rel)) return null;
  return rel;
}

export function isWorkflowPathAllowed(root: string, allowedPatterns: readonly string[] | undefined, path: string): boolean {
  if (!allowedPatterns || allowedPatterns.length === 0) return true;
  return allowedPatterns.some((pattern) => {
    const normalized = normalizeWorkspacePattern(root, pattern);
    if (!normalized) return false;
    return matchPath(path, normalized) || path === normalized || path.startsWith(`${normalized}/`);
  });
}
