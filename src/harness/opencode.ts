// FORGE Harness Adapter — OpenCode
// Delegates a bounded unit of work to the OpenCode agent runtime through its
// documented non-interactive CLI (`opencode run --format json`). No GUI
// automation, no screen scraping: the JSON event stream is the contract.

import { runBoundedProcess } from "../environments/harness/process-runner.js";
import { resolveCommand, CommandResolutionError } from "../environments/harness/executable.js";
import { parseOpenCodeStream } from "./parse.js";
import {
  HarnessResultSchema,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessConfig,
  type HarnessProbe,
  type HarnessRequest,
  type HarnessResult,
} from "./types.js";

export const OPENCODE_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  toolUse: true,
  fileEdits: true,
  shell: true,
  structuredOutput: true,
  sessionResume: true,
  worktreeIsolation: true,
  localExecution: false,
  readOnlyMode: false,
};

export const DEFAULT_OPENCODE_BIN = "opencode";

export class OpenCodeHarnessAdapter implements HarnessAdapter {
  readonly id = "opencode" as const;
  readonly capabilities = OPENCODE_CAPABILITIES;
  private readonly bin: string;
  private cachedArgv: readonly string[] | null = null;

  constructor(private readonly config: HarnessConfig = {}) {
    this.bin = config.opencodeBin ?? DEFAULT_OPENCODE_BIN;
  }

  /** Resolve once: an npm shim is read, never executed through a shell. */
  private commandArgv(): readonly string[] {
    if (this.cachedArgv) return this.cachedArgv;
    const resolved = resolveCommand(this.bin);
    this.cachedArgv = resolved.argv;
    return resolved.argv;
  }

  async probe(): Promise<HarnessProbe> {
    const started = Date.now();
    let base: readonly string[];
    try {
      base = this.commandArgv();
    } catch (error) {
      return {
        harnessId: this.id,
        available: false,
        version: null,
        detail: error instanceof CommandResolutionError ? error.message : `opencode binary not found at ${this.bin}`,
        latencyMs: Date.now() - started,
      };
    }
    const proc = await runBoundedProcess([...base, "--version"], {
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      timeoutMs: 15_000,
      maxOutputBytes: 64 * 1024,
    });
    const versionText = (proc.stdout || proc.stderr).trim().split(/\r?\n/)[0] ?? "";
    const version = /(\d+\.\d+\.\d+[^\s]*)/.exec(versionText)?.[1] ?? null;
    return {
      harnessId: this.id,
      available: proc.exitCode === 0,
      version,
      detail: proc.exitCode === 0 ? `opencode ${version ?? "unknown version"}` : `opencode --version exited ${proc.exitCode}: ${versionText.slice(0, 300)}`,
      latencyMs: Date.now() - started,
    };
  }

  async execute(req: HarnessRequest): Promise<HarnessResult> {
    const argv = [...this.commandArgv(), "run", "--format", "json"];
    const model = req.model
      ? req.provider && !req.model.includes("/")
        ? `${req.provider}/${req.model}`
        : req.model
      : undefined;
    if (model) argv.push("--model", model);
    if (req.metadata["agent"]) argv.push("--agent", req.metadata["agent"]);
    if (req.metadata["worktree"] === "true") argv.push("--worktree");
    // OpenCode has no separate system-prompt flag; the instruction block is
    // prepended explicitly so it stays visible in the session transcript.
    const prompt = req.systemPrompt
      ? `<system-instructions>\n${req.systemPrompt}\n</system-instructions>\n\n${req.prompt}`
      : req.prompt;
    argv.push(prompt);

    const started = Date.now();
    const proc = await runBoundedProcess(argv, {
      cwd: req.workspace,
      env: { ...process.env } as Record<string, string>,
      timeoutMs: req.timeoutMs,
      maxOutputBytes: req.maxOutputBytes,
      signal: req.signal,
    });

    const parsed = parseOpenCodeStream(proc.stdout);
    const errors = [...parsed.errors];
    if (proc.exitCode !== 0 && proc.stderr.trim()) errors.push(proc.stderr.trim().slice(0, 4000));
    if (proc.truncated) errors.push("output truncated at maxOutputBytes");
    if (proc.timedOut) errors.push(`timed out after ${req.timeoutMs}ms`);
    const hasWorkEvidence = parsed.text.trim().length > 0 || parsed.artifacts.length > 0 || parsed.toolCalls > 0;
    if (!hasWorkEvidence && !proc.timedOut && !proc.cancelled && errors.length === 0) {
      errors.push("harness exited 0 but produced no text, artifacts or tool calls");
    }
    const status = proc.cancelled
      ? "cancelled"
      : proc.timedOut
        ? "timed-out"
        : proc.exitCode !== 0 || errors.length > 0
          ? "failed"
          : "succeeded";

    return HarnessResultSchema.parse({
      harnessId: this.id,
      status,
      exitCode: proc.exitCode,
      output: parsed.text,
      sessionId: parsed.sessionId,
      artifacts: parsed.artifacts,
      usage: parsed.usage,
      errors: errors.slice(0, 64),
      toolCalls: parsed.toolCalls,
      durationMs: Date.now() - started,
      // Redact the prompt from the recorded argv: it may contain workspace data.
      command: [...argv.slice(0, -1), "<prompt>"],
    });
  }
}
