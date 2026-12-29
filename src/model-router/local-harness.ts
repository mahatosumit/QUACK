// FORGE Harness Adapter — Local llama.cpp endpoint
// Lives in model-router because it performs model access (fetch is confined to
// this module by the effect-boundary lint). Speaks the OpenAI-compatible
// surface llama.cpp exposes, so no new SDK is introduced.

import { resolveModelFn, type ProviderDescriptor } from "./router.js";
import {
  HarnessResultSchema,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessConfig,
  type HarnessProbe,
  type HarnessRequest,
  type HarnessResult,
} from "../harness/types.js";
import type { ModelRequest } from "../contracts/model.js";

export const LOCAL_CAPABILITIES: HarnessCapabilities = {
  streaming: true,
  // Unverified until measured against the running model: no tool protocol or
  // file mutation is implemented through this route, only text completion.
  toolUse: false,
  fileEdits: false,
  shell: false,
  structuredOutput: false,
  sessionResume: false,
  worktreeIsolation: false,
  localExecution: true,
  readOnlyMode: true,
};

const DEFAULT_BASE_URL = "http://127.0.0.1:8081/v1";
const DEFAULT_MODEL = "qwen4-35b-a3b";
const DEFAULT_KEY_ENV = "LOCAL_MODEL_API_KEY";
const PROBE_TIMEOUT_MS = 5_000;

export class LocalEndpointHarnessAdapter implements HarnessAdapter {
  readonly id = "local-llama" as const;
  readonly capabilities = LOCAL_CAPABILITIES;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKeyEnvVar: string;

  constructor(private readonly config: HarnessConfig = {}) {
    this.baseUrl = config.localBaseUrl ?? DEFAULT_BASE_URL;
    this.model = config.localModel ?? DEFAULT_MODEL;
    this.apiKeyEnvVar = config.localApiKeyEnvVar ?? DEFAULT_KEY_ENV;
  }

  private descriptor(): ProviderDescriptor {
    return {
      id: "local-llama",
      kind: "openai-compatible",
      baseUrl: this.baseUrl,
      apiKeyEnvVar: this.apiKeyEnvVar,
      model: this.model,
      contextWindow: 32_768,
      maxOutputTokens: 4096,
    };
  }

  async probe(): Promise<HarnessProbe> {
    const started = Date.now();
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/+$/, "")}/models`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        return { harnessId: this.id, available: false, version: null, detail: `GET /models returned HTTP ${res.status}`, latencyMs };
      }
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
      const hasModel = ids.includes(this.model);
      return {
        harnessId: this.id,
        available: true,
        version: null,
        detail: hasModel
          ? `local endpoint reachable at ${this.baseUrl}; model ${this.model} is served`
          : `local endpoint reachable at ${this.baseUrl}; served models: ${ids.slice(0, 8).join(", ") || "(none reported)"} (requested ${this.model})`,
        latencyMs,
      };
    } catch (error) {
      return {
        harnessId: this.id,
        available: false,
        version: null,
        detail: `local endpoint unreachable at ${this.baseUrl}: ${String(error).slice(0, 300)}`,
        latencyMs: Date.now() - started,
      };
    }
  }

  async execute(req: HarnessRequest): Promise<HarnessResult> {
    const started = Date.now();
    const descriptor = this.descriptor();
    const apiKey = process.env[this.apiKeyEnvVar] ?? "local";
    const env: Record<string, string | undefined> = { ...process.env, [this.apiKeyEnvVar]: apiKey };
    const modelFn = resolveModelFn(descriptor, env);

    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(new Error("harness timeout")), req.timeoutMs);
    timer.unref?.();
    const signals = [timeoutController.signal, ...(req.signal ? [req.signal] : [])];

    const request: ModelRequest = {
      messages: [
        ...(req.systemPrompt
          ? [{ role: "system" as const, content: req.systemPrompt, provenance: "runtime-framing" as const }]
          : []),
        { role: "user" as const, content: req.prompt, provenance: "runtime-framing" as const },
      ],
      capabilityCards: [],
      activeGrants: [],
      maxOutputTokens: 4096,
      signal: AbortSignal.any(signals),
    };

    let output = "";
    const errors: string[] = [];
    let tokensIn: number | undefined;
    let tokensOut: number | undefined;
    let cancelled = false;
    let timedOut = false;
    try {
      for await (const event of modelFn.complete(request)) {
        if (event.type === "text-delta") output += event.text;
        else if (event.type === "usage") {
          tokensIn = event.tokensIn;
          tokensOut = event.tokensOut;
        } else if (event.type === "error") {
          errors.push(`${event.error.code}: ${event.error.message}`.slice(0, 4000));
        }
      }
    } catch (error) {
      if (timeoutController.signal.aborted) timedOut = true;
      else if (req.signal?.aborted) cancelled = true;
      else errors.push(String(error).slice(0, 4000));
    } finally {
      clearTimeout(timer);
    }

    const status = cancelled ? "cancelled" : timedOut ? "timed-out" : errors.length > 0 ? "failed" : output.trim().length === 0 ? "failed" : "succeeded";
    if (status === "failed" && errors.length === 0) errors.push("local model returned an empty response");
    return HarnessResultSchema.parse({
      harnessId: this.id,
      status,
      exitCode: status === "succeeded" ? 0 : 1,
      output,
      sessionId: null,
      artifacts: [],
      usage: {
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
      },
      errors: errors.slice(0, 64),
      toolCalls: 0,
      durationMs: Date.now() - started,
      command: ["local-llama", "--base-url", this.baseUrl, "--model", this.model],
    });
  }
}
