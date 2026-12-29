/**
 * QUACK Phase 3 - Tool Intent System
 *
 * Implements untrusted tool intent parsing, schema validation, and capability mapping.
 * All tool requests from models are treated as untrusted intent and must map to
 * a formal CapabilityRequest evaluated by the CapabilityBroker.
 */

import { ToolIntent } from "./types.js";
import {
  CapabilityRequest,
  CapabilityActionClass,
  buildToolCapabilityRequest,
} from "../security/capability-broker.js";
import type { Permission } from "../security/permissions.js";

/**
 * Maps a canonical capability id to the underlying permission the CapabilityBroker
 * evaluates against. Kept explicit so model-generated tool intents are always
 * mediated by the permission-backed broker (no ambient authority).
 */
const PERMISSION_FOR_CAPABILITY: Readonly<Record<string, Permission>> = {
  "filesystem.read": "workspace.read",
  "filesystem.write": "workspace.write",
  "filesystem.delete": "workspace.delete",
  "network.http": "network.http",
  "shell.execute": "terminal.execute",
  "git.read": "git.read",
  "git.write": "git.write",
  "memory.read": "memory.read",
  "memory.write": "memory.write",
  "plugin.execute": "plugin.execute",
  "process.spawn": "process.spawn",
  "secret.read": "secrets.read",
};

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parametersSchema?: Record<string, unknown>;
  readonly actionClass: CapabilityActionClass;
  readonly canonicalCapabilityId: string;
  readonly defaultResourceScope?: string;
}

export interface ToolIntentValidationResult {
  readonly valid: boolean;
  readonly intent?: ToolIntent;
  readonly errors?: string[];
}

export class ToolIntentManager {
  private readonly _registeredTools: Map<string, ToolDefinition> = new Map();

  constructor() {
    this._registerDefaultTools();
  }

  private _registerDefaultTools(): void {
    // Read actions
    this.registerTool({
      name: "read_file",
      description: "Read contents of a file",
      actionClass: "READ",
      canonicalCapabilityId: "filesystem.read",
    });
    this.registerTool({
      name: "list_directory",
      description: "List directory entries",
      actionClass: "READ",
      canonicalCapabilityId: "filesystem.read",
    });
    this.registerTool({
      name: "grep_search",
      description: "Search text in workspace files",
      actionClass: "READ",
      canonicalCapabilityId: "filesystem.read",
    });
    this.registerTool({
      name: "web_fetch",
      description: "Fetch web content",
      actionClass: "READ",
      canonicalCapabilityId: "network.http",
    });

    // Reversible changes
    this.registerTool({
      name: "write_file",
      description: "Write or create a file in workspace",
      actionClass: "REVERSIBLE_CHANGE",
      canonicalCapabilityId: "filesystem.write",
    });
    this.registerTool({
      name: "edit_file",
      description: "Edit lines in an existing file",
      actionClass: "REVERSIBLE_CHANGE",
      canonicalCapabilityId: "filesystem.write",
    });
    this.registerTool({
      name: "delete_file",
      description: "Delete a file in workspace",
      actionClass: "REVERSIBLE_CHANGE",
      canonicalCapabilityId: "filesystem.delete",
    });
    this.registerTool({
      name: "save_memory",
      description: "Store persistent agent memory item",
      actionClass: "REVERSIBLE_CHANGE",
      canonicalCapabilityId: "memory.write",
    });

    // Irreversible / Privileged actions
    this.registerTool({
      name: "execute_command",
      description: "Run shell command in sandboxed environment",
      actionClass: "IRREVERSIBLE_ACTION",
      canonicalCapabilityId: "shell.execute",
    });
    this.registerTool({
      name: "git_commit",
      description: "Create a git commit",
      actionClass: "IRREVERSIBLE_ACTION",
      canonicalCapabilityId: "git.write",
    });
    this.registerTool({
      name: "git_push",
      description: "Push git commits to remote repository",
      actionClass: "IRREVERSIBLE_ACTION",
      canonicalCapabilityId: "git.write",
    });
    this.registerTool({
      name: "deploy_service",
      description: "Deploy service or application",
      actionClass: "IRREVERSIBLE_ACTION",
      canonicalCapabilityId: "plugin.execute",
    });
  }

  public registerTool(tool: ToolDefinition): void {
    this._registeredTools.set(tool.name, tool);
  }

  public getTool(name: string): ToolDefinition | undefined {
    return this._registeredTools.get(name);
  }

  public listTools(): readonly ToolDefinition[] {
    return Array.from(this._registeredTools.values());
  }

  /**
   * Validates raw model output into a typed ToolIntent.
   */
  public validateRawIntent(raw: unknown): ToolIntentValidationResult {
    if (!raw || typeof raw !== "object") {
      return {
        valid: false,
        errors: ["Tool intent must be a non-null object"],
      };
    }

    const obj = raw as Record<string, unknown>;
    const toolName = typeof obj.toolName === "string" ? obj.toolName.trim() : "";

    if (!toolName) {
      return {
        valid: false,
        errors: ["Tool intent is missing required field 'toolName'"],
      };
    }

    const parameters =
      obj.parameters && typeof obj.parameters === "object" && !Array.isArray(obj.parameters)
        ? (obj.parameters as Record<string, unknown>)
        : {};

    const intentId =
      typeof obj.intentId === "string" && obj.intentId.trim().length > 0
        ? obj.intentId.trim()
        : `intent_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const rationale = typeof obj.rationale === "string" ? obj.rationale : undefined;
    const expectedOutcome =
      typeof obj.expectedOutcome === "string" ? obj.expectedOutcome : undefined;

    const intent: ToolIntent = {
      intentId,
      toolName,
      parameters,
      rationale,
      expectedOutcome,
    };

    return {
      valid: true,
      intent,
    };
  }

  /**
   * Maps a ToolIntent to an immutable CapabilityRequest for mediation by CapabilityBroker.
   */
  public mapToCapabilityRequest(
    intent: ToolIntent,
    context: {
      actor: string;
      agentId?: string;
      missionId?: string;
      taskId?: string;
      workspaceRoot?: string;
    }
  ): CapabilityRequest {
    const toolDef = this._registeredTools.get(intent.toolName);
    const capabilityId = toolDef?.canonicalCapabilityId ?? `custom:tool:${intent.toolName}`;
    const permission: Permission | undefined = PERMISSION_FOR_CAPABILITY[capabilityId];

    // Without a mapped permission the request is denied by the broker (safe-by-default).
    // The fallback permission is intentionally NOT in the agent default allow-list so
    // unmapped/unknown tools are denied rather than silently granted read access.
    const input: import("../core/types.js").JsonObject = intent.parameters as import("../core/types.js").JsonObject;

    return buildToolCapabilityRequest({
      taskId: context.taskId,
      missionId: context.missionId,
      agentId: context.agentId,
      actor: context.actor,
      toolId: intent.toolName,
      permission: permission ?? "external.write",
      input,
      reason: intent.rationale || `Agent execution of tool ${intent.toolName}`,
    });
  }
}
