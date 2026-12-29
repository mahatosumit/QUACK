import { createId, fail, ok, type JsonObject, type QuackResult } from "./types.js";
import { type EventBus } from "../events/event-bus.js";
import type { CapabilityBroker } from "../security/capability-broker.js";
import { buildToolCapabilityRequest } from "../security/capability-broker.js";
import { redactSecrets } from "../security/secret-provider.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  ModelRequest,
  ModelResponse,
  ModelStreamChunk,
  TokenUsage,
} from "../models/runtime.js";
import type { GovernedModelRuntime } from "../models/governed-runtime.js";

export interface ModelInvocationContext {
  readonly sessionId?: string;
  readonly missionId?: string;
  readonly taskId?: string;
  readonly executionId?: string;
  readonly actor: string;
  readonly signal?: AbortSignal;
}

export interface ModelGateway {
  generate(request: ModelRequest, context: ModelInvocationContext): Promise<QuackResult<ModelResponse>>;
  stream(request: ModelRequest, context: ModelInvocationContext): AsyncIterable<ModelStreamChunk>;
  embed?(request: EmbeddingRequest, context: ModelInvocationContext): Promise<QuackResult<EmbeddingResponse>>;
}

export class GovernedModelGateway implements ModelGateway {
  constructor(
    private readonly runtime: GovernedModelRuntime,
    private readonly capabilityBroker?: CapabilityBroker,
    private readonly eventBus?: EventBus,
  ) {}

  async generate(
    request: ModelRequest,
    context: ModelInvocationContext,
  ): Promise<QuackResult<ModelResponse>> {
    if (context.signal?.aborted) {
      return fail({
        code: "cancellation.aborted",
        message: "Operation was cancelled.",
        category: "cancellation",
        recoverable: false,
      });
    }

    if (this.capabilityBroker) {
      const capRequest = buildToolCapabilityRequest({
        actor: context.actor,
        missionId: context.missionId,
        taskId: context.taskId,
        toolId: "model.generate",
        permission: "provider.invoke",
        input: {
          model: request.model ?? "default",
          promptLength: request.prompt.length,
        },
        reason: `Model generation request for ${request.model ?? "default model"}`,
      });

      const decision = await this.capabilityBroker.resolve(capRequest);
      if (!decision.granted) {
        return fail({
          code: "model.permission_denied",
          message: `Capability broker denied model generation: ${decision.reason}`,
          category: "permission",
          recoverable: false,
          context: { reason: decision.reason },
        });
      }
    }

    // Apply wire secret redaction to request prompt if necessary
    const sanitizedPrompt = redactSecrets(request.prompt);
    const sanitizedRequest: ModelRequest = {
      ...request,
      prompt: sanitizedPrompt,
      system: request.system ? redactSecrets(request.system) : undefined,
    };

    const result = await this.runtime.generate(sanitizedRequest, {
      missionId: context.missionId,
      taskId: context.taskId,
      actor: context.actor,
      signal: context.signal,
    });

    if (!result.ok) {
      return result;
    }

    // Sanitize response text and emit event
    const sanitizedText = redactSecrets(result.data.text);
    const response: ModelResponse = {
      ...result.data,
      text: sanitizedText,
    };

    if (this.eventBus) {
      void this.eventBus.emit("model.routed", {
        executionId: context.executionId ?? response.id,
        providerId: response.providerId,
        model: response.model,
        latencyMs: response.latencyMs,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      }, {
        sessionId: context.sessionId,
        missionId: context.missionId,
        taskId: context.taskId,
        executionId: context.executionId,
        actor: context.actor,
      });
    }

    return ok(response);
  }

  async *stream(
    request: ModelRequest,
    context: ModelInvocationContext,
  ): AsyncIterable<ModelStreamChunk> {
    if (context.signal?.aborted) {
      throw new Error("Operation was cancelled.");
    }

    if (this.capabilityBroker) {
      const capRequest = buildToolCapabilityRequest({
        actor: context.actor,
        missionId: context.missionId,
        taskId: context.taskId,
        toolId: "model.stream",
        permission: "provider.invoke",
        input: {
          model: request.model ?? "default",
          promptLength: request.prompt.length,
        },
        reason: `Model stream request for ${request.model ?? "default model"}`,
      });

      const decision = await this.capabilityBroker.resolve(capRequest);
      if (!decision.granted) {
        throw new Error(`Capability broker denied model streaming: ${decision.reason}`);
      }
    }

    const sanitizedPrompt = redactSecrets(request.prompt);
    const sanitizedRequest: ModelRequest = {
      ...request,
      prompt: sanitizedPrompt,
      system: request.system ? redactSecrets(request.system) : undefined,
    };

    for await (const chunk of this.runtime.stream(sanitizedRequest, {
      missionId: context.missionId,
      taskId: context.taskId,
      actor: context.actor,
      signal: context.signal,
    })) {
      if (context.signal?.aborted) {
        break;
      }
      const sanitizedChunk: ModelStreamChunk = {
        ...chunk,
        text: redactSecrets(chunk.text),
      };

      if (this.eventBus) {
        void this.eventBus.emit("model.stream.chunk", {
          providerId: sanitizedChunk.providerId,
          model: sanitizedChunk.model,
          done: sanitizedChunk.done,
          textLength: sanitizedChunk.text.length,
        }, {
          sessionId: context.sessionId,
          missionId: context.missionId,
          taskId: context.taskId,
          executionId: context.executionId,
          actor: context.actor,
        });
      }

      yield sanitizedChunk;
    }
  }
}
