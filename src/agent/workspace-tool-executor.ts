/**
 * Actual filesystem executor for `quack agent` (and reusable by tests).
 *
 * Authorization happens in the OODA loop's CapabilityBroker immediately before
 * this executor is invoked. This module owns the second half of the boundary:
 * every path is resolved canonically inside the authorized workspace, and file
 * writes are performed atomically (temp file + rename) so a failed write does
 * not leave a partially written target.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolExecutorFn } from "./ooda-loop.js";
import { assertNoReparsePoints, readFileContained, resolveContainedPath, writeFileContainedAtomic } from "../tools/workspace-paths.js";

export interface WorkspaceToolExecutorOptions {
  readonly workspaceRoot: string;
  /** Handles tools owned by other executors (probeSystem fallback, etc.). */
  readonly fallback?: ToolExecutorFn;
}

export function createWorkspaceToolExecutor(options: WorkspaceToolExecutorOptions): ToolExecutorFn {
  return async (toolName, parameters, ctx) => {
    const workspaceRoot = options.workspaceRoot ?? ctx.workspaceRoot ?? process.cwd();

    switch (toolName) {
      case "list_directory":
      case "core.workspace.list-files": {
        const target = resolveContainedPath(workspaceRoot, String(parameters.path ?? "."));
        assertNoReparsePoints(workspaceRoot, target);
        const depth = Number(parameters.depth ?? 1);
        const entries = readdirSync(target, { withFileTypes: true }).filter((entry) => !entry.isSymbolicLink());
        const result: Array<{ name: string; isDirectory: boolean; path: string }> = [];
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          result.push({ name: entry.name, isDirectory: entry.isDirectory(), path: join(target, entry.name) });
          if (entry.isDirectory() && depth > 1) {
            try {
              const subDir = join(target, entry.name);
              assertNoReparsePoints(workspaceRoot, subDir);
              const sub = readdirSync(subDir, { withFileTypes: true }).filter((se) => !se.isSymbolicLink());
              for (const se of sub) {
                if (se.name.startsWith(".")) continue;
                result.push({
                  name: `${entry.name}/${se.name}`,
                  isDirectory: se.isDirectory(),
                  path: join(target, entry.name, se.name),
                });
              }
            } catch { /* skip unreadable subdirs */ }
          }
        }
        return { path: target, entries: result, count: result.length };
      }
      case "read_file":
      case "core.workspace.read-file": {
        const target = resolveContainedPath(workspaceRoot, String(parameters.path));
        const content = readFileContained(workspaceRoot, String(parameters.path)).toString("utf8");
        return { path: target, content, lines: content.split("\n").length };
      }
      case "write_file":
      case "core.workspace.write-file": {
        const content = String(parameters.content ?? "");
        const written = writeFileContainedAtomic(workspaceRoot, String(parameters.path), content);
        return { path: written.target, bytesWritten: Buffer.byteLength(content, "utf8"), status: "written" };
      }
      case "grep_search":
      case "core.workspace.code-search": {
        const pattern = String(parameters.pattern);
        const maxResults = Number(parameters.maxResults ?? 50);
        const matches: Array<{ file: string; line: number; text: string }> = [];
        if (maxResults <= 0) return { pattern, matches, count: 0 };
        const walk = (dir: string): void => {
          if (matches.length >= maxResults) return;
          assertNoReparsePoints(workspaceRoot, dir);
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (matches.length >= maxResults) return;
            if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
            if (entry.isSymbolicLink()) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            if (!entry.name.match(/\.(js|ts|md|json|txt)$/)) continue;
            try {
              const lines = readFileContained(workspaceRoot, full).toString("utf8").split("\n");
              for (let i = 0; i < lines.length; i++) {
                if (lines[i].includes(pattern)) {
                  matches.push({ file: full, line: i + 1, text: lines[i].trim().slice(0, 200) });
                  if (matches.length >= maxResults) return;
                }
              }
            } catch (error) {
              if ((error as { code?: string })?.code === "workspace.path_outside_root") {
                throw error;
              }
              /* skip unreadable files */
            }
          }
        };
        walk(resolveContainedPath(workspaceRoot, "."));
        return { pattern, matches, count: matches.length };
      }
      default:
        if (!options.fallback) throw new Error(`Tool not found: ${toolName}`);
        return options.fallback(toolName, parameters, ctx);
    }
  };
}
