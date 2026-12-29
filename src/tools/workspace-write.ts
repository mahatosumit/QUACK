import { type QuackTool, type ToolExecutionContext, type ToolMetadata, type ToolResult } from "./tool.js";
import { fail, ok, type QuackResult } from "../core/types.js";
import { classifyFile, isProtectedClassification } from "../selfmod/protected-core-policy.js";
import { writeFileContainedAtomic } from "./workspace-paths.js";

/**
 * Input for the WorkspaceWriteFileTool.
 */
export interface WorkspaceWriteFileInput {
  readonly path: string;
  readonly content: string;
  readonly createDirectories?: boolean;
  readonly overwrite?: boolean;
}

/**
 * Output from the WorkspaceWriteFileTool.
 */
export interface WorkspaceWriteFileOutput {
  readonly path: string;
  readonly bytesWritten: number;
  readonly created: boolean;
  readonly overwritten: boolean;
}

/**
 * QuackTool that writes a file within the workspace.
 * Requires the workspace.write permission.
 */
export class WorkspaceWriteFileTool implements QuackTool<WorkspaceWriteFileInput, WorkspaceWriteFileOutput> {
  readonly id = "core.workspace.write-file";

  constructor(private readonly options: { readonly workspaceRoot: string; readonly maxWriteBytes?: number }) {}

  describe(): ToolMetadata {
    return {
      id: this.id,
      name: "Write Workspace File",
      description: "Writes a UTF-8 text file under the configured workspace root.",
      permissions: ["workspace.write"],
      inputSchema: {
        type: "object",
        required: ["path", "content"],
        properties: {
          path: { type: "string", description: "Path to the file to write, relative to workspace root." },
          content: { type: "string", description: "UTF-8 text content to write to the file." },
          createDirectories: { type: "boolean", description: "Create parent directories if they don't exist (defaults to false)." },
          overwrite: { type: "boolean", description: "Overwrite existing file (defaults to false)." },
        },
        additionalProperties: false,
      },
    };
  }

  validateInput(input: unknown): QuackResult<WorkspaceWriteFileInput> {
    if (!isObject(input)) return invalidInput(this.id, "Write file input must be an object.");
    if (typeof input.path !== "string" || input.path.trim().length === 0) {
      return invalidInput(this.id, "Write file tool requires non-empty string input.path.");
    }
    if (typeof input.content !== "string") {
      return invalidInput(this.id, "Write file tool requires string input.content.");
    }
    if ("createDirectories" in input && typeof input.createDirectories !== "boolean") {
      return invalidInput(this.id, "Write file input.createDirectories must be a boolean.");
    }
    if ("overwrite" in input && typeof input.overwrite !== "boolean") {
      return invalidInput(this.id, "Write file input.overwrite must be a boolean.");
    }
    return ok({
      path: input.path,
      content: input.content,
      createDirectories: input.createDirectories as boolean | undefined,
      overwrite: input.overwrite as boolean | undefined,
    });
  }

  async execute(
    input: WorkspaceWriteFileInput,
    _context: ToolExecutionContext,
  ): Promise<ToolResult<WorkspaceWriteFileOutput>> {
    // Security: validate the workspace root is set and is a string
    if (typeof this.options.workspaceRoot !== "string" || this.options.workspaceRoot.trim().length === 0) {
      throw new Error("Workspace root is not properly configured.");
    }

    // Security: protected/security-critical files can never be mutated through this generic
    // tool, approved or not — only the governed self-mod worktree pipeline may touch them.
    const classification = classifyFile(input.path);
    if (isProtectedClassification(classification)) {
      throw new Error(
        `Refusing to write "${input.path}": classified as ${classification}, which cannot be modified through the generic write tool.`,
      );
    }
    const maxWriteBytes = this.options.maxWriteBytes ?? 5_000_000;
    if (input.content.length > maxWriteBytes) {
      throw new Error(`Content exceeds maximum write size of ${maxWriteBytes} bytes.`);
    }

    const result = writeFileContainedAtomic(this.options.workspaceRoot, input.path, input.content, {
      createDirectories: input.createDirectories === true,
      overwrite: input.overwrite === true,
    });

    return {
      output: {
        path: input.path,
        bytesWritten: Buffer.byteLength(input.content, "utf-8"),
        created: !result.existed,
        overwritten: result.existed,
      },
    };
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidInput<T>(toolId: string, message: string): QuackResult<T> {
  return fail({
    code: "tool.invalid_input",
    message,
    category: "tool",
    recoverable: true,
    context: { toolId },
  });
}
