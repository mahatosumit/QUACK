// FORGE environments — local execution (ADR-0007 self-contained missions;
// CAPABILITIES.md environment indirection). The ONLY module (with container)
// that touches effect seams. Secrets are injected per-exec and never logged.

import { execFile, exec, execSync, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, existsSync, readdirSync, statSync, rmSync } from "node:fs";
import { dirname, basename, relative, resolve, isAbsolute, join } from "node:path";
import { hostname } from "node:os";
import type { Environment, EnvIdentity, ExecResult, DirEntry, FileStat } from "../contracts/env.js";
import { Sha256HexSchema, type Argv, type SecretName, type Sha256Hex, type WorkspacePath } from "../contracts/base.js";
import { PathEscapeError } from "../gate/gate.js";
import { spawnSync } from "node:child_process";

export const EXEC_TIMEOUT_DEFAULT_MS = 120_000;
export const OUTPUT_MAX_BYTES = 2 * 1024 * 1024; // capture cap; oversized → truncated
const CAS_LOCK_STALE_MS = 60_000;

export interface LocalEnvironmentOptions {
  /** Cooperative cross-process CAS lock timeout. */
  readonly casLockTimeoutMs?: number;
  /** Test-only synchronization seam; never configured by production callers. */
  readonly onCasPreconditionEvaluated?: () => void;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Keep only the workspace-relative form inside the workspace root. */
export function assertInsideWorkspace(root: string, absolute: string): string {
  const rel = relative(root, absolute);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new PathEscapeError(absolute);
  }
  return rel.split("\\").join("/");
}

/**
 * POSIX whole-tree termination (GATE B fix). SIGKILLs every descendant of
 * rootPid leaves-up, then sweeps the process group and the root itself.
 * Best-effort and total (never throws): every step is individually guarded
 * and the `ps` snapshot has a bounded timeout with a root-only fallback.
 *
 * Rationale (CI-demonstrated): process-group leadership cannot be assumed.
 * An exec'd child was observed sharing its launcher's group (pgid != pid),
 * so a group-only kill targets an empty group while the fallback kills only
 * the direct child — orphaning the subtree, which survives indefinitely.
 * Enumerating the tree works with or without group leadership, mirroring
 * the Windows `taskkill /T` strategy. Known residual: snapshot-then-kill
 * races (a PID recycled mid-sweep) — same class as any pid-based kill.
 */
export function killTreePosix(rootPid: number): void {
  try {
    let descendants: number[] = [];
    try {
      const out = spawnSync("ps", ["-eo", "pid,ppid"], { encoding: "utf8", timeout: 5000, windowsHide: true })?.stdout?.toString() as string;
      const childrenOf = new Map<number, number[]>();
      for (const line of out.split("\n").slice(1)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
        const list = childrenOf.get(ppid);
        if (list) list.push(pid);
        else childrenOf.set(ppid, [pid]);
      }
      // BFS from the root discovers parents before children.
      const seen = new Set<number>([rootPid]);
      const queue: number[] = [rootPid];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const c of childrenOf.get(cur) ?? []) {
          if (!seen.has(c)) {
            seen.add(c);
            queue.push(c);
          }
        }
      }
      seen.delete(rootPid);
      descendants = [...seen];
    } catch {
      descendants = [];
    }
    // Reversed BFS order kills deeper processes before their parents.
    for (let i = descendants.length - 1; i >= 0; i--) {
      try {
        process.kill(descendants[i]!, "SIGKILL");
      } catch {
        /* already dead or reaped */
      }
    }
    try {
      process.kill(-rootPid, "SIGKILL");
    } catch {
      /* no such group — expected when leadership never took effect */
    }
    try {
      process.kill(rootPid, "SIGKILL");
    } catch {
      /* already dead */
    }
  } catch {
    /* total function: never throws */
  }
}

/**
 * Windows: npm/git/etc. are .cmd/.bat shims that execFile cannot spawn
 * directly. Resolve argv[0] against PATH; if it is a .cmd/.bat shim, route
 * through cmd.exe /d /s /c with each argument quoted (inner quotes doubled).
 * Residual risk (SECURITY-THREAT-MODEL T-06): grant matching still operates
 * on the ORIGINAL argv vector, and & | > < inside an argument are quoted with
 * the argument, so metacharacters cannot introduce new commands.
 */
function resolveWindowsCommand(argv: Argv): { command: string; args: string[]; rawCmdline: string | null } {
  if (process.platform !== "win32") return { command: argv[0]!, args: [...argv.slice(1)], rawCmdline: null };
  const first = argv[0]!;
  if (/.(exe|com)$/i.test(first)) return { command: first, args: [...argv.slice(1)], rawCmdline: null };
  const exts = (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";");
  const dirs = (process.env["PATH"] ?? "").split(";").filter((d) => d.length > 0);
  let shim: string | null = null;
  outer: for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, first + ext.toLowerCase());
      if (existsSync(candidate)) {
        if (/.(exe|com)$/i.test(candidate)) return { command: candidate, args: [...argv.slice(1)], rawCmdline: null };
        shim = candidate;
        break outer;
      }
    }
  }
  if (!shim) return { command: first, args: [...argv.slice(1)], rawCmdline: null }; // execFile surfaces the error
  const q = (a: string) => '"' + a.replace(/"/g, '""') + '"';
  const inner = [q(shim), ...argv.slice(1).map(q)].join(" ");
  // raw string executed via exec(): node's exec already routes through
  // `cmd.exe /d /s /c "<command>"`, so we supply only the inner command with
  // its own argument quoting (node's execFile arg-quoting backslash-escapes
  // quotes, which cmd.exe cannot parse).
  return { command: "cmd.exe", args: [], rawCmdline: inner };
}
export class LocalEnvironment implements Environment {
  readonly identity: EnvIdentity;
  private readonly realRoot: string;
  private outputs = new Map<string, { bytes: Buffer; truncated: boolean }>();

  constructor(readonly workspaceRoot: string, private readonly options: LocalEnvironmentOptions = {}) {
    this.workspaceRoot = resolve(workspaceRoot);
    // Canonical root: the workspace directory itself may be reached through a
    // symlink/junction (e.g. %TEMP%); containment must compare real paths.
    this.realRoot = existsSync(this.workspaceRoot) ? realpathSync(this.workspaceRoot) : this.workspaceRoot;
    const fp = createHash("sha256")
      .update(`local|${hostname()}|${process.platform}|${this.workspaceRoot}`)
      .digest("hex");
    this.identity = { type: "local", hostFingerprint: Sha256HexSchema.parse(fp) };
  }

  /** Canonical workspace containment (CWE-59 class): resolve the REAL path of
   *  the deepest existing ancestor so directory symlinks/junctions inside the
   *  workspace cannot redirect reads/writes/exec-cwd outside it; reject
   *  Windows canonicalization aliases (drive-relative, ADS, trailing dot/space
   *  segments) that let the checked name differ from the effected name. */
  private absolute(p: WorkspacePath): string {
    const raw = String(p);
    if (process.platform === "win32" && /^[a-zA-Z]:(?![\\/])/.test(raw)) {
      throw new PathEscapeError(p); // drive-relative ("C:foo") — ambiguous target
    }
    const abs = resolve(this.workspaceRoot, p);
    let probe = abs;
    const suffix: string[] = [];
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) break;
      suffix.unshift(basename(probe));
      probe = parent;
    }
    const realBase = existsSync(probe) ? realpathSync(probe) : probe;
    const realAbs = suffix.length > 0 ? join(realBase, ...suffix) : realBase;
    const rel = relative(this.realRoot, realAbs);
    if (rel === "") return this.realRoot; // the workspace root itself
    if (rel.startsWith("..") || isAbsolute(rel)) throw new PathEscapeError(p);
    if (process.platform === "win32") {
      for (const seg of rel.split(/[\\/]+/)) {
        if (seg === "") continue;
        if (/[. ]$/.test(seg) || seg.includes(":")) throw new PathEscapeError(p); // alias/ADS segments
      }
    }
    return realAbs;
  }

  resolveReal(p: WorkspacePath): WorkspacePath {
    const abs = this.absolute(p);
    const real = existsSync(abs) ? realpathSync(abs) : abs; // pre-creation paths resolve lexically
    const rel = relative(this.realRoot, real);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return rel.split("\\").join("/") as WorkspacePath;
    }
    throw new PathEscapeError(p);
  }

  /** Resolves an outputHandle returned by exec() into the captured bytes.
   *  The host persists them into the artifact store and records the ref. */
  output(handle: string): { bytes: Buffer; truncated: boolean } {
    const o = this.outputs.get(handle);
    if (!o) throw new Error(`unknown output handle ${handle}`);
    return o;
  }

  exec(req: {
    argv: Argv;
    cwd: WorkspacePath;
    timeoutMs: number;
    env: ReadonlyMap<SecretName, string>;
    signal: AbortSignal;
    isolationProfile: string;
  }): Promise<ExecResult> {
    const cwdAbs = this.absolute(req.cwd);

    if (req.isolationProfile === "sandboxed") {
      for (const arg of req.argv) {
        if (typeof arg !== "string") continue;
        // Block absolute paths and obvious escapes in sandboxed mode
        if (isAbsolute(arg) || arg.includes("..")) {
          throw new PathEscapeError(arg);
        }
      }
    }

    const started = Date.now();
    const self = this;
    return new Promise((resolveP) => {
      const childEnv: Record<string, string> = {};
      // Minimal env: nothing inherited except a few OS-required names —
      // secrets are injected per-dispatch, never read from ambient environment.
      for (const k of ["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TMP", "TEMP"]) {
        const v = process.env[k];
        if (v !== undefined) childEnv[k] = v;
      }
      for (const [name, value] of req.env) childEnv[name] = value;

      const finish = (child: ChildProcess, err: Error | null | undefined, so: string | Buffer, se: string | Buffer) => {
        let signal: string | null = child.signalCode ?? null;
        const numericCode = (err as (NodeJS.ErrnoException & { code?: unknown }) | null | undefined)?.code;
        const errno = (err as (NodeJS.ErrnoException & { errno?: number }) | null | undefined)?.errno;
        let exit: number | null;
        if (signal !== null) exit = null;
        else if (!err) exit = child.exitCode ?? 0;
        else if (typeof numericCode === "number" && numericCode >= 0 && numericCode <= 255) exit = numericCode;
        else if (typeof errno === "number" && errno < 0) {
          exit = null; // spawn fault (e.g. ENOENT) — surfaced via the signal field
          signal = ("ERRNO" + String(Math.abs(errno))).slice(0, 16);
        } else exit = child.exitCode ?? 1;
        const soBuf = Buffer.from(so ?? "");
        const seBuf = Buffer.from(se ?? "");
        const combined = Buffer.concat([soBuf, seBuf]);
        const isMaxBuffer =
          (err as (NodeJS.ErrnoException & { code?: unknown }) | null | undefined)?.code ===
          "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const truncated =
          isMaxBuffer ||
          combined.byteLength > OUTPUT_MAX_BYTES ||
          soBuf.byteLength >= OUTPUT_MAX_BYTES ||
          seBuf.byteLength >= OUTPUT_MAX_BYTES;
        const out = combined.subarray(0, OUTPUT_MAX_BYTES);
        const handle = sha256Hex(out) + "-" + self.outputs.size;
        self.outputs.set(handle, { bytes: out, truncated });
        resolveP({ exit, signal, outputHandle: handle, durationMs: Date.now() - started });
      };

      const { command, args, rawCmdline } = resolveWindowsCommand(req.argv);
      const common = {
        cwd: cwdAbs,
        timeout: req.timeoutMs,
        killSignal: "SIGKILL" as const,
        maxBuffer: OUTPUT_MAX_BYTES,
        env: childEnv,
        detached: process.platform !== "win32",
      };
      let timeoutTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        const pid = child.pid;
        if (pid) {
          if (process.platform === "win32") {
            try {
              spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
            } catch {
              try { child.kill("SIGKILL"); } catch {}
            }
          } else {
            // GATE B fix: never assume group leadership — enumerate and kill
            // the whole tree (group sweep + root sweep included). Total.
            try {
              killTreePosix(pid);
            } catch {
              try { child.kill("SIGKILL"); } catch {}
            }
          }
        } else {
          try { child.kill("SIGKILL"); } catch {}
        }
      };

      if (req.timeoutMs > 0 && req.timeoutMs < 2147483647) {
        timeoutTimer = setTimeout(() => {
          onAbort();
        }, req.timeoutMs);
      }

      const finishCallback = (err: Error | null | undefined, so: string | Buffer, se: string | Buffer) => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        req.signal.removeEventListener("abort", onAbort);
        finish(child, err, so, se);
      };

      const child = rawCmdline !== null
        ? exec(rawCmdline, common, (err, so, se) => finishCallback(err, so, se))
        : execFile(command, args, common, (err, so, se) => finishCallback(err, so, se));

      if (req.signal.aborted) {
        onAbort();
      } else {
        req.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  stat(p: WorkspacePath): FileStat {
    const abs = this.absolute(p);
    const s = statSync(abs);
    return {
      size: s.size,
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
    };
  }

  realpath(p: WorkspacePath): WorkspacePath {
    return this.resolveReal(p);
  }

  mkdir(p: WorkspacePath): void {
    mkdirSync(this.absolute(p), { recursive: true });
  }

  readDir(p: WorkspacePath): DirEntry[] {
    const abs = p === ("." as WorkspacePath) || p === ("" as WorkspacePath) ? this.workspaceRoot : this.absolute(p);
    if (!existsSync(abs)) return [];
    const entries = readdirSync(abs, { withFileTypes: true });
    return entries.map((e) => ({
      name: e.name,
      isDirectory: e.isDirectory(),
      isFile: e.isFile(),
    }));
  }

  readFile(p: WorkspacePath): Uint8Array {
    return readFileSync(this.absolute(p));
  }

  putFile(p: WorkspacePath, bytes: Uint8Array): { afterHash: Sha256Hex } {
    const abs = this.absolute(p);
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = abs + ".forge-tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
    writeFileSync(tmp, bytes);
    try {
      renameSync(tmp, abs); // atomic same-filesystem replace
    } catch (err: any) {
      if (err?.code === "EPERM" || err?.code === "EBUSY") {
        // Windows transient file lock: retry briefly before direct overwrite
        let success = false;
        for (let i = 0; i < 5; i++) {
          try {
            const end = Date.now() + 10;
            while (Date.now() < end) {}
            renameSync(tmp, abs);
            success = true;
            break;
          } catch {}
        }
        if (!success) {
          writeFileSync(abs, bytes);
          try { unlinkSync(tmp); } catch {}
        }
      } else {
        throw err;
      }
    }
    return { afterHash: Sha256HexSchema.parse(sha256Hex(bytes)) };
  }

  compareAndSwapFile(p: WorkspacePath, expectedBeforeHash: string | null, bytes: Uint8Array): { afterHash: Sha256Hex } {
    const abs = this.absolute(p);
    mkdirSync(dirname(abs), { recursive: true });
    const lock = this.acquireCasLock(abs);
    try {
      let actual: string | null = null;
      if (existsSync(abs)) actual = sha256Hex(readFileSync(abs));
      if (actual !== expectedBeforeHash) {
        throw new Error(`CAS precondition failed on "${p}": expectedBeforeHash was "${expectedBeforeHash ?? "null"}", but actual beforeHash is "${actual ?? "null"}" (EFFECT_UNKNOWN)`);
      }
      this.options.onCasPreconditionEvaluated?.();

      // Recheck while holding the cooperative cross-process lock. Any other
      // FORGE writer using this protocol must wait; a non-cooperating writer
      // is detected here when it changes the target before replacement.
      let confirmed: string | null = null;
      if (existsSync(abs)) confirmed = sha256Hex(readFileSync(abs));
      if (confirmed !== expectedBeforeHash) {
        throw new Error(`CAS precondition failed on "${p}": target changed during the transaction (EFFECT_UNKNOWN)`);
      }
      return this.putFileAbsolute(abs, bytes);
    } finally {
      this.releaseCasLock(lock);
    }
  }

  private putFileAbsolute(abs: string, bytes: Uint8Array): { afterHash: Sha256Hex } {
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = abs + ".forge-tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
    writeFileSync(tmp, bytes, { flag: "wx" });
    try {
      renameSync(tmp, abs);
    } catch (err: any) {
      if (err?.code === "EPERM" || err?.code === "EBUSY") {
        for (let i = 0; i < 5; i++) {
          try {
            const end = Date.now() + 10;
            while (Date.now() < end) {}
            renameSync(tmp, abs);
            return { afterHash: Sha256HexSchema.parse(sha256Hex(bytes)) };
          } catch {}
        }
      }
      try { unlinkSync(tmp); } catch {}
      throw new Error(`CAS replacement failed for "${abs}" without overwrite (${String(err?.code ?? err)}) (EFFECT_UNKNOWN)`);
    }
    return { afterHash: Sha256HexSchema.parse(sha256Hex(bytes)) };
  }

  private acquireCasLock(abs: string): { directory: string; token: string } {
    const directory = abs + ".forge-lock";
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const timeoutMs = this.options.casLockTimeoutMs ?? 5_000;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        mkdirSync(directory);
        writeFileSync(join(directory, "owner.json"), JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }), { flag: "wx" });
        return { directory, token };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (this.casLockIsStale(directory)) {
          try { rmSync(directory, { recursive: true, force: true }); } catch {}
          continue;
        }
        if (Date.now() >= deadline) throw new Error(`CAS lock acquisition timed out for "${abs}"`);
        const wait = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(wait, 0, 0, Math.min(10, Math.max(1, deadline - Date.now())));
      }
    }
  }

  private casLockIsStale(directory: string): boolean {
    try {
      const owner = JSON.parse(readFileSync(join(directory, "owner.json"), "utf8")) as { pid?: unknown };
      if (typeof owner.pid === "number") {
        try {
          process.kill(owner.pid, 0);
          return false;
        } catch {
          return true;
        }
      }
      return Date.now() - statSync(directory).mtimeMs > CAS_LOCK_STALE_MS;
    } catch {
      try { return Date.now() - statSync(directory).mtimeMs > CAS_LOCK_STALE_MS; } catch { return true; }
    }
  }

  private releaseCasLock(lock: { directory: string; token: string }): void {
    try {
      const owner = JSON.parse(readFileSync(join(lock.directory, "owner.json"), "utf8")) as { token?: unknown };
      if (owner.token === lock.token) rmSync(lock.directory, { recursive: true, force: true });
    } catch {
      /* lock cleanup is best effort; stale-lock recovery handles crashed owners */
    }
  }
}

/**
 * Binds model-submitted paths to the canonical paths authorized by the Gate.
 * A changed symlink/junction is detected immediately before the capability
 * touches the file. This is a fail-closed guard; true cross-process atomic
 * no-follow semantics still depend on the host filesystem and are documented
 * by the caller's threat model.
 */
export class CanonicalPathEnvironment implements Environment {
  readonly identity: EnvIdentity;

  constructor(private readonly base: Environment, private readonly bindings: ReadonlyMap<string, string>) {
    this.identity = base.identity;
  }

  private bound(path: WorkspacePath): WorkspacePath {
    const expected = this.bindings.get(String(path));
    if (!expected) return path;
    const actual = String(this.base.realpath(path));
    if (actual !== expected) throw new PathEscapeError(path);
    return expected as WorkspacePath;
  }

  exec(req: Parameters<Environment["exec"]>[0]): Promise<ExecResult> {
    return this.base.exec({ ...req, cwd: this.bound(req.cwd) });
  }
  output(handle: string): { bytes: Uint8Array; truncated: boolean } { return this.base.output(handle); }
  readFile(path: WorkspacePath): Uint8Array { return this.base.readFile(this.bound(path)); }
  putFile(path: WorkspacePath, bytes: Uint8Array): { afterHash: Sha256Hex } { return this.base.putFile(this.bound(path), bytes); }
  compareAndSwapFile(path: WorkspacePath, expected: string | null, bytes: Uint8Array): { afterHash: Sha256Hex } {
    if (!this.base.compareAndSwapFile) throw new Error("compare-and-swap is unavailable in this environment");
    return this.base.compareAndSwapFile(this.bound(path), expected, bytes);
  }
  realpath(path: WorkspacePath): WorkspacePath { return this.base.realpath(this.bound(path)); }
  mkdir(path: WorkspacePath): void { this.base.mkdir?.(this.bound(path)); }
  readDir(path: WorkspacePath): DirEntry[] { return this.base.readDir ? this.base.readDir(this.bound(path)) : []; }
  stat(path: WorkspacePath): FileStat { if (!this.base.stat) throw new Error("stat is unavailable in this environment"); return this.base.stat(this.bound(path)); }
}
