/**
 * QUACK Phase 3 - Observation Engine
 *
 * Truthfully records operational post-action state, telemetry, logs, and side-effects.
 * Maintains a strict separation between factual observation and subjective verification.
 */

import { NormalizedToolResult } from "../agent/types.js";
import { DiffCollector, FileDiff } from "./diff-collector.js";

export interface SystemObservation {
  readonly observationId: string;
  readonly timestamp: string;
  readonly diffs: readonly FileDiff[];
  readonly logs: readonly string[];
  readonly toolSummary?: string;
  readonly stateSnapshot?: Record<string, unknown>;
  readonly hasSideEffects: boolean;
}

export class ObservationEngine {
  private readonly _diffCollector: DiffCollector = new DiffCollector();
  private readonly _collectedLogs: string[] = [];

  public get diffCollector(): DiffCollector {
    return this._diffCollector;
  }

  public recordLog(log: string): void {
    this._collectedLogs.push(`[${new Date().toISOString()}] ${log}`);
  }

  public captureObservation(params: {
    toolResult?: NormalizedToolResult;
    fileChanges?: Array<{ path: string; currentContent?: string }>;
    extraLogs?: string[];
    stateSnapshot?: Record<string, unknown>;
  }): SystemObservation {
    const observationId = `obs_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const timestamp = new Date().toISOString();

    const diffs: FileDiff[] = [];
    if (params.fileChanges) {
      for (const change of params.fileChanges) {
        const diff = this._diffCollector.computeDiff(change.path, change.currentContent);
        if (diff) {
          diffs.push(diff);
          if (change.currentContent !== undefined) {
            this._diffCollector.recordSnapshot(change.path, change.currentContent);
          }
        }
      }
    }

    const logs = [...(params.extraLogs || [])];
    if (params.toolResult) {
      if (params.toolResult.status === "SUCCESS") {
        logs.push(`Tool '${params.toolResult.toolName}' succeeded in ${params.toolResult.executionTimeMs}ms`);
      } else {
        logs.push(`Tool '${params.toolResult.toolName}' finished with status ${params.toolResult.status}: ${params.toolResult.error || "no error detail"}`);
      }
    }

    const hasSideEffects =
      diffs.length > 0 ||
      (params.toolResult?.status === "SUCCESS" &&
        ["write_file", "edit_file", "delete_file", "execute_command", "git_commit"].includes(
          params.toolResult.toolName
        ));

    return {
      observationId,
      timestamp,
      diffs,
      logs,
      toolSummary: params.toolResult
        ? `${params.toolResult.toolName} -> ${params.toolResult.status}`
        : undefined,
      stateSnapshot: params.stateSnapshot,
      hasSideEffects,
    };
  }

  public reset(): void {
    this._diffCollector.clear();
    this._collectedLogs.length = 0;
  }
}
