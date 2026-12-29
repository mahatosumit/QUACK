// FORGE Executable Resolution
// Child processes are spawned without a shell so prompt text can never be
// interpreted as shell syntax. On Windows that means an npm `.cmd` shim cannot
// be executed directly; this resolver reads the shim and returns the real
// argv (an .exe path or `node <cli.js>`), failing closed when it cannot.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export interface ResolvedCommand {
  readonly argv: readonly string[];
  /** How the command was resolved, for diagnostics (never contains secrets). */
  readonly source: string;
}

export class CommandResolutionError extends Error {
  constructor(readonly bin: string) {
    super(`cannot resolve executable "${bin}" on PATH`);
    this.name = "CommandResolutionError";
  }
}

interface ResolveOptions {
  readonly platform?: NodeJS.Platform;
  readonly pathEnv?: string;
  readonly exists?: (path: string) => boolean;
  readonly readFile?: (path: string) => string;
}

const QUOTED = /"([^"]+)"/g;

/** Expand the two placeholders npm shims use, then find the real target. */
export function resolveWindowsShim(shimPath: string, readFile: (p: string) => string, exists: (p: string) => boolean): string[] | null {
  let content: string;
  try {
    content = readFile(shimPath);
  } catch {
    return null;
  }
  const dir = dirname(shimPath);
  const expanded = content
    .replace(/%dp0%/gi, dir)
    .replace(/%_prog%/gi, "node")
    .replace(/%~dp0/gi, dir);
  const tokens: string[] = [];
  for (const match of expanded.matchAll(QUOTED)) {
    const token = match[1];
    if (token) tokens.push(token);
  }
  // Prefer the last existing executable/script target in the shim.
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (/\.(exe)$/i.test(token) && exists(token)) return [token];
    if (/\.(js|mjs|cjs)$/i.test(token) && exists(token)) return ["node", token];
  }
  return null;
}

export function resolveCommand(bin: string, options: ResolveOptions = {}): ResolvedCommand {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const readFile = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));

  if (isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) {
    if (!exists(bin)) throw new CommandResolutionError(bin);
    return { argv: [bin], source: "explicit path" };
  }

  const pathEnv = options.pathEnv ?? process.env["PATH"] ?? "";
  const dirs = pathEnv.split(platform === "win32" ? ";" : ":").filter(Boolean);
  // On Windows the extensionless file next to an npm shim is a POSIX script,
  // not something CreateProcess can run: probe explicit extensions only.
  const names = platform === "win32" ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`] : [bin];

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (!exists(candidate)) continue;
      if (platform === "win32" && /\.(cmd|bat)$/i.test(candidate)) {
        const argv = resolveWindowsShim(candidate, readFile, exists);
        if (argv) return { argv, source: `npm shim ${candidate}` };
        continue;
      }
      return { argv: [candidate], source: "PATH" };
    }
  }
  throw new CommandResolutionError(bin);
}
