// FORGE Harness Adapter — Pi
// Delegates a bounded unit of work to the Pi coding agent through its
// documented non-interactive JSON mode (`pi -p --mode json`). Pi is invoked as
// `node <cli-entry>` so no shell quoting is involved and the prompt is passed
// as exactly one argv element.

import { existsSync } from "node:fs";
import { runBoundedProcess } from "../environments/harness/process-runner.js";
import { parsePiStream } from "./parse.js";
import {
  HarnessResultSchema,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessConfig,
  type HarnessProbe,
  type HarnessRequest,
  type HarnessResult,
} from "./types.js";

export const PI_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  toolUse: true,
  fileEdits: true,
  shell: true,
  structuredOutput: true,
  sessionResume: true,
  worktreeIsolation: false,
  localExecution: true,
  readOnlyMode: true,
};

export class PiHarnessAdapter implements HarnessAdapter {
  readonly id = "pi" as const;
  readonly capabilities = PI_CAPABILITIES;
  private readonly nodeBin: string;
  private readonly cliEntry: string | undefined;
  private readonly agentDir: string | undefined;

  constructor(private readonly config: HarnessConfig = {}) {
    this.nodeBin = config.piNodeBin ?? "node";
    this.cliEntry = config.piCliEntry;
    this.agentDir = config.piAgentDir;
  }

  private baseArgv(): string[] | null {
    if (!this.cliEntry || !existsSync(this.cliEntry)) return null;
    return [this.nodeBin, this.cliEntry];
  }

  async probe(): Promise<HarnessProbe> {
    const started = Date.now();
    const base = this.baseArgv();
    if (!base) {
      return {
        harnessId: this.id,
        available: false,
        version: null,
        detail: "pi CLI entry not configured or missing (set PI_CLI_ENTRY or harness config piCliEntry)",
        latencyMs: Date.now() - started,
      };
    }
    const proc = await runBoundedProcess([...base, "--version"], {
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      timeoutMs: 15_000,
      maxOutputBytes: 64 * 1024,
    });
    const text = (proc.stdout || proc.stderr).trim().split(/\r?\n/).filter((l) => l && !l.startsWith("Warning: No models"))[0] ?? "";
    const version = /(\d+\.\d+\.\d+[^\s]*)/.exec(text)?.[1] ?? null;
    return {
      harnessId: this.id,
      available: proc.exitCode === 0,
      version,
      detail: proc.exitCode === 0 ? `pi ${version ?? "unknown version"}` : `pi exited ${proc.exitCode}: ${text.slice(0, 300)}`,
      latencyMs: Date.now() - started,
    };
  }

  async execute(req: HarnessRequest): Promise<HarnessResult> {
    const started = Date.now();
    const base = this.baseArgv();
    if (!base) {
      return HarnessResultSchema.parse({
        harnessId: this.id,
        status: "failed",
        exitCode: null,
        output: "",
        sessionId: null,
        artifacts: [],
        usage: {},
        errors: ["pi CLI entry not configured or missing"],
        durationMs: 0,
        command: ["pi", "<unresolved>"],
      });
    }

    const argv = [...base, "-p", "--mode", "json"];
    if (req.provider) argv.push("--provider", req.provider);
    if (req.model) argv.push("--model", req.model);
    if (this.agentDir) argv.push("--agent-dir", this.agentDir);
    if (req.metadata["sessionDir"]) argv.push("--session-dir", req.metadata["sessionDir"]);
    else argv.push("--no-session");
    // Bounded delegation starts from the prompt, not from the operator's whole
    // global instruction set. Context files, skills and templates are opt-in.
    if (req.metadata["contextFiles"] !== "true") argv.push("--no-context-files");
    if (req.metadata["skills"] !== "true") argv.push("--no-skills");
    if (req.metadata["promptTemplates"] !== "true") argv.push("--no-prompt-templates");
    if (req.metadata["thinking"]) argv.push("--thinking", req.metadata["thinking"]);
    if (req.readOnly) argv.push("--tools", "read,grep,find,ls");
    const prompt = req.systemPrompt
      ? `<system-instructions>\n${req.systemPrompt}\n</system-instructions>\n\n${req.prompt}`
      : req.prompt;
    argv.push(prompt);

    const proc = await runBoundedProcess(argv, {
      cwd: req.workspace,
      env: { ...process.env } as Record<string, string>,
      timeoutMs: req.timeoutMs,
      maxOutputBytes: req.maxOutputBytes,
      signal: req.signal,
    });

    const parsed = parsePiStream(proc.stdout);
    const errors = [...parsed.errors];
    if (proc.exitCode !== 0 && proc.stderr.trim()) errors.push(proc.stderr.trim().slice(0, 4000));
    if (proc.truncated) errors.push("output truncated at maxOutputBytes");
    if (proc.timedOut) errors.push(`timed out after ${req.timeoutMs}ms`);
    // Evidence of work: text, a file artifact, or a tool call. A harness that
    // exits 0 with none of these did nothing, and "nothing" is not success.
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
      command: [...argv.slice(0, -1), "<prompt>"],
    });
  }
}
