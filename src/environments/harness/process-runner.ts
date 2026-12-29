// FORGE Harness Process Runner
// The only place harness delegation touches child processes. Bounded by
// construction: output caps, wall-clock timeout with process-tree kill, and
// cooperative cancellation through an AbortSignal.

import { spawn } from "node:child_process";
import { ProcessTreeDriver } from "../execution/process-tree.js";

export interface BoundedProcessOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
  /** Optional stdin payload, written then closed. */
  readonly stdin?: string;
}

export interface BoundedProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly truncated: boolean;
}

const KILL_GRACE_MS = 2000;

export async function runBoundedProcess(
  argv: readonly string[],
  options: BoundedProcessOptions,
): Promise<BoundedProcessResult> {
  const [executable, ...args] = argv;
  if (!executable) throw new Error("runBoundedProcess requires argv[0]");

  const started = Date.now();
  return new Promise<BoundedProcessResult>((resolve) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const append = (chunks: Buffer[], chunk: Buffer, budget: number, used: number): number => {
      const remaining = budget - used;
      if (remaining <= 0) {
        truncated = true;
        return used;
      }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        truncated = true;
        return budget;
      }
      chunks.push(chunk);
      return used + chunk.length;
    };

    child.stdout?.on("data", (c: Buffer) => {
      stdoutBytes = append(stdoutChunks, c, options.maxOutputBytes, stdoutBytes);
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderrBytes = append(stderrChunks, c, options.maxOutputBytes, stderrBytes);
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin);
    }

    let killTimer: NodeJS.Timeout | undefined;
    const terminate = (reason: "timeout" | "cancel") => {
      if (settled) return;
      if (reason === "timeout") timedOut = true;
      else cancelled = true;
      void ProcessTreeDriver.killProcessTree(child.pid ?? null);
      // Hard guarantee: if the tree survives the best-effort kill, stop waiting.
      killTimer = setTimeout(() => finish(null), KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const timeout = setTimeout(() => terminate("timeout"), options.timeoutMs);
    timeout.unref?.();

    const onAbort = () => terminate("cancel");
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        durationMs: Date.now() - started,
        timedOut,
        cancelled,
        truncated,
      });
    };

    child.on("error", (err) => {
      stderrChunks.push(Buffer.from(String(err)));
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}
