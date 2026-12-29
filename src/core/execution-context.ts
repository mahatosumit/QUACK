import { createId, type JsonObject } from "./types.js";
import { type EventBus } from "../events/event-bus.js";
import { type CapabilityBroker } from "../security/capability-broker.js";
import { type ModelGateway } from "./model-gateway.js";

export interface ExecutionContextOptions {
  readonly sessionId: string;
  readonly missionId?: string;
  readonly taskId?: string;
  readonly executionId?: string;
  readonly actor?: string;
  readonly workspaceRoot: string;
  readonly signal?: AbortSignal;
  readonly eventBus: EventBus;
  readonly capabilityBroker?: CapabilityBroker;
  readonly modelGateway?: ModelGateway;
  readonly metadata?: JsonObject;
}

export class ExecutionContext {
  readonly sessionId: string;
  readonly missionId?: string;
  readonly taskId?: string;
  readonly executionId: string;
  readonly actor?: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  readonly eventBus: EventBus;
  readonly capabilityBroker?: CapabilityBroker;
  readonly modelGateway?: ModelGateway;
  readonly metadata: JsonObject;
  private readonly abortController?: AbortController;

  constructor(options: ExecutionContextOptions) {
    this.sessionId = options.sessionId;
    this.missionId = options.missionId;
    this.taskId = options.taskId;
    this.executionId = options.executionId ?? createId("exec");
    this.actor = options.actor;
    this.workspaceRoot = options.workspaceRoot;
    this.eventBus = options.eventBus;
    this.capabilityBroker = options.capabilityBroker;
    this.modelGateway = options.modelGateway;
    this.metadata = options.metadata ?? {};

    if (options.signal) {
      this.signal = options.signal;
    } else {
      this.abortController = new AbortController();
      this.signal = this.abortController.signal;
    }
  }

  abort(reason?: string): void {
    if (this.abortController && !this.abortController.signal.aborted) {
      this.abortController.abort(reason ? new Error(reason) : undefined);
    }
  }

  createChildContext(overrides: Partial<ExecutionContextOptions> = {}): ExecutionContext {
    let childSignal = overrides.signal;
    let childAbortController: AbortController | undefined;

    if (!childSignal) {
      childAbortController = new AbortController();
      childSignal = childAbortController.signal;

      if (this.signal.aborted) {
        childAbortController.abort(this.signal.reason);
      } else {
        const onParentAbort = () => {
          childAbortController?.abort(this.signal.reason);
          this.signal.removeEventListener("abort", onParentAbort);
        };
        this.signal.addEventListener("abort", onParentAbort);
      }
    }

    return new ExecutionContext({
      sessionId: overrides.sessionId ?? this.sessionId,
      missionId: overrides.missionId ?? this.missionId,
      taskId: overrides.taskId ?? this.taskId,
      executionId: overrides.executionId ?? createId("exec"),
      actor: overrides.actor ?? this.actor,
      workspaceRoot: overrides.workspaceRoot ?? this.workspaceRoot,
      signal: childSignal,
      eventBus: overrides.eventBus ?? this.eventBus,
      capabilityBroker: overrides.capabilityBroker ?? this.capabilityBroker,
      modelGateway: overrides.modelGateway ?? this.modelGateway,
      metadata: { ...this.metadata, ...(overrides.metadata ?? {}) },
    });
  }
}
