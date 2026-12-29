/**
 * Streaming Runtime — Real-time mission execution with event streaming
 *
 * Provides WebSocket/SSE-compatible event streaming for mission execution,
 * enabling real-time UIs and progress tracking.
 */

import { EventBus } from "../events/event-bus.js";
import { type QuackRuntime } from "../runtime/runtime.js";
import { type ToolInvocation } from "../tools/tool.js";
import { createId, now } from "../core/types.js";

import { isPermission } from "../security/permissions.js";

export interface StreamOptions {
  /** Mission ID (generated if not provided) */
  missionId?: string;
  /** Agent ID to use */
  agentId?: string;
  /** Approved permissions */
  approvedPermissions?: string[];
  /** Additional context for the mission */
  context?: string;
  /** Abort signal for cancellation */
  signal?: AbortSignal;
}

export interface StreamEvent {
  type: StreamEventType;
  missionId: string;
  stageId?: string;
  nodeId?: string;
  timestamp: string;
  data: unknown;
}

export type StreamEventType =
  | "mission_started"
  | "mission_completed"
  | "mission_failed"
  | "stage_started"
  | "stage_completed"
  | "stage_failed"
  | "node_started"
  | "node_completed"
  | "node_failed"
  | "tool_call"
  | "tool_result"
  | "tool_error"
  | "approval_requested"
  | "approval_resolved"
  | "checkpoint_saved"
  | "checkpoint_restored"
  | "log"
  | "metric"
  | "error";

export interface MissionStreamResult {
  missionId: string;
  success: boolean;
  finalEvent?: StreamEvent;
  events: StreamEvent[];
}

export class StreamingRuntime {
  private runtime: QuackRuntime;
  private eventBus: EventBus;
  private activeStreams = new Map<string, StreamController>();

  constructor(runtime: QuackRuntime, eventBus: EventBus) {
    this.runtime = runtime;
    this.eventBus = eventBus;
  }

  /**
   * Execute a mission with full event streaming
   */
  async *executeStream(goal: string, options: StreamOptions = {}): AsyncGenerator<StreamEvent, MissionStreamResult, undefined> {
    const missionId = options.missionId ?? createId("mission");
    const controller = new StreamController(missionId, this.eventBus);
    this.activeStreams.set(missionId, controller);

    try {
      // Emit mission started
      yield controller.emit({
        type: "mission_started",
        missionId,
        timestamp: now(),
        data: { goal, agentId: options.agentId },
      });

      // Submit mission through runtime
      const result = await this.runtime.submitGoal(goal, "streaming", {
        missionId,
        agentId: options.agentId,
        approvedPermissions: options.approvedPermissions?.filter(isPermission),
        origin: "sdk",
        signal: options.signal,
      });

      if (!result.ok) {
        const errorEvent = controller.emit({
          type: "mission_failed",
          missionId,
          timestamp: now(),
          data: { error: result.error.message },
        });
        yield errorEvent;
        return { missionId, success: false, finalEvent: errorEvent, events: controller.getEvents() };
      }

      const task = result.data;

      // Stream task execution events
      for await (const event of this.streamTaskEvents(task.id, controller)) {
        yield event;
      }

      // Check final status
      const completed = task.status === "completed";
      const finalEvent = controller.emit({
        type: completed ? "mission_completed" : "mission_failed",
        missionId,
        timestamp: now(),
        data: {
          status: task.status,
          summary: (task.result as any)?.summary,
          receipt: (task.result as any)?.receipt,
        },
      });
      yield finalEvent;

      return { missionId, success: completed, finalEvent, events: controller.getEvents() };
    } finally {
      this.activeStreams.delete(missionId);
    }
  }

  private async *streamTaskEvents(taskId: string, controller: StreamController): AsyncGenerator<StreamEvent> {
    // In a real implementation, this would subscribe to the task's event stream
    // For now, we simulate by polling task status and emitting events
    let lastStatus = "";
    let attempts = 0;

    while (attempts < 300) { // 5 minutes max
      await new Promise((r) => setTimeout(r, 1000));
      attempts++;

      // In real implementation, get events from the runtime's event bus
      // This is a simplified version
      const task = await this.getTaskStatus(taskId);
      if (!task) continue;

      if (task.status !== lastStatus) {
        yield controller.emit({
          type: task.status === "running" ? "stage_started" : "stage_completed",
          missionId: controller.missionId,
          timestamp: now(),
          data: { taskId, status: task.status },
        });
        lastStatus = task.status;
      }

      if (task.status === "completed" || task.status === "failed") {
        break;
      }
    }
  }

  private async getTaskStatus(taskId: string): Promise<{ id: string; status: string; result?: any } | null> {
    // Would integrate with actual task store
    return null;
  }

  /**
   * Get active stream controller for a mission
   */
  getStream(missionId: string): StreamController | undefined {
    return this.activeStreams.get(missionId);
  }

  /**
   * Cancel a running mission stream
   */
  async cancelStream(missionId: string): Promise<boolean> {
    const controller = this.activeStreams.get(missionId);
    if (controller) {
      controller.cancel();
      return true;
    }
    return false;
  }
}

export class StreamController {
  public readonly missionId: string;
  private events: StreamEvent[] = [];
  private cancelled = false;
  private eventBus: EventBus;
  private subscribers = new Set<(event: StreamEvent) => void>();

  constructor(missionId: string, eventBus: EventBus) {
    this.missionId = missionId;
    this.eventBus = eventBus;
  }

  emit(event: StreamEvent): StreamEvent {
    this.events.push(event);
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // Ignore
      }
    }
    return event;
  }

  subscribe(callback: (event: StreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  getEvents(): StreamEvent[] {
    return [...this.events];
  }

  cancel(): void {
    this.cancelled = true;
    this.emit({
      type: "mission_failed",
      missionId: this.missionId,
      timestamp: now(),
      data: { error: "Cancelled by user", cancelled: true },
    });
  }

  isCancelled(): boolean {
    return this.cancelled;
  }
}

/**
 * Create a streaming runtime wrapper
 */
export function createStreamingRuntime(runtime: QuackRuntime, eventBus: EventBus): StreamingRuntime {
  return new StreamingRuntime(runtime, eventBus);
}