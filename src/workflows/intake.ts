import { z } from "zod";
import { PathEscapeError } from "../gate/gate.js";
import { LocalEnvironment } from "../environments/local.js";
import { WorkspacePathSchema } from "../contracts/base.js";
import {
  getWorkflowDefinition,
  WORKFLOW_IDS,
  WorkflowIdSchema,
  WorkflowValidationError,
  WORKFLOW_VERSION,
  type WorkflowDefinition,
  type WorkflowId,
} from "./catalog.js";

export { WorkflowValidationError } from "./catalog.js";
export type { WorkflowValidationCode, WorkflowValidationIssue } from "./catalog.js";

export interface WorkflowIntake {
  readonly workflowId: WorkflowId;
  readonly version: typeof WORKFLOW_VERSION;
  readonly objective: string;
  readonly desiredResult: string;
  readonly sourcePaths: readonly string[];
  readonly outputPath?: string;
}

const RawWorkflowInputSchema = z.object({
  workflowId: z.unknown(),
  version: z.unknown(),
  objective: z.unknown(),
  desiredResult: z.unknown(),
  sourcePaths: z.unknown(),
  outputPath: z.unknown().optional(),
}).strict();

const FORBIDDEN_AUTHORITY_FIELDS = new Set([
  "customGrants",
  "authorityLevel",
  "customCriteria",
  "network",
  "mcp",
  "mcpTools",
  "instructions",
  "prompt",
  "systemPrompt",
  "grants",
  "cwd",
  "workingDirectory",
  "env",
  "environment",
  "outputInstructions",
]);

function fail(code: ConstructorParameters<typeof WorkflowValidationError>[0], message: string, path: readonly (string | number)[] = []): never {
  throw new WorkflowValidationError(code, message, path);
}

function asRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    fail("field-shape", "workflow intake must be an object");
  }
  return input as Record<string, unknown>;
}

function rejectForbiddenFields(input: Record<string, unknown>): void {
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_AUTHORITY_FIELDS.has(key)) {
      fail("forbidden-authority", `workflow field "${key}" is server-owned and cannot be supplied`, [key]);
    }
  }
}

function preflightIdentity(input: Record<string, unknown>): { id: WorkflowId; version: number; definition: WorkflowDefinition } {
  const rawId = input["workflowId"];
  if (typeof rawId === "string" && !WORKFLOW_IDS.includes(rawId as WorkflowId)) {
    fail("unknown-workflow", `unknown workflow ID: ${rawId}`, ["workflowId"]);
  }
  const idResult = WorkflowIdSchema.safeParse(rawId);
  if (!idResult.success) fail("field-shape", "workflowId must be a known workflow ID", ["workflowId"]);

  const version = input["version"];
  if (typeof version === "number" && version !== WORKFLOW_VERSION) {
    fail("unsupported-version", `unsupported workflow version: ${version}`, ["version"]);
  }
  if (!Number.isInteger(version)) fail("field-shape", "version must be an integer", ["version"]);
  const definition = getWorkflowDefinition(idResult.data, version as number);
  return { id: idResult.data, version: version as number, definition };
}

function parseText(value: unknown, field: "objective" | "desiredResult", maxLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || value.trim().length === 0) {
    fail("field-shape", `${field} must be non-blank text of at most ${maxLength} characters`, [field]);
  }
  return value.trim();
}

function validateSourcePath(value: unknown, index: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) {
    fail("path-containment", "source path must be a non-empty workspace-relative string", ["sourcePaths", index]);
  }
  if (
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.endsWith("/") ||
    value.split("/").includes("..")
  ) {
    fail("path-containment", `source path is not a safe workspace-relative path: ${value}`, ["sourcePaths", index]);
  }
  const parsed = WorkspacePathSchema.safeParse(value);
  if (!parsed.success) fail("path-containment", `source path is not valid: ${value}`, ["sourcePaths", index]);
  return value;
}

function canonicalSources(rawSources: unknown, definition: WorkflowDefinition, workspaceRoot: string): string[] {
  if (!Array.isArray(rawSources)) fail("field-shape", "sourcePaths must be an array", ["sourcePaths"]);
  if (rawSources.length < definition.minSourcePaths || rawSources.length > definition.maxSourcePaths) {
    fail("count", `sourcePaths must contain ${definition.minSourcePaths}–${definition.maxSourcePaths} files`, ["sourcePaths"]);
  }

  const environment = new LocalEnvironment(workspaceRoot);
  const canonical: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawSources.length; i++) {
    const source = validateSourcePath(rawSources[i], i);
    let normalized: string;
    try {
      normalized = String(environment.resolveReal(source as never));
    } catch (error) {
      if (error instanceof PathEscapeError) {
        fail("path-containment", error.message, ["sourcePaths", i]);
      }
      fail("source-existence", `source path cannot be resolved: ${source}`, ["sourcePaths", i]);
    }
    let stat: { isFile: boolean };
    try {
      stat = environment.stat(normalized as never);
    } catch {
      fail("source-existence", `source file does not exist: ${source}`, ["sourcePaths", i]);
    }
    if (!stat.isFile) fail("source-existence", `source path is not an individual file: ${source}`, ["sourcePaths", i]);
    if (seen.has(normalized)) fail("count", `source path is duplicated after canonicalization: ${normalized}`, ["sourcePaths", i]);
    seen.add(normalized);
    canonical.push(normalized);
  }
  return canonical;
}

function parseOutputPath(value: unknown, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || value.trim().length === 0) {
    fail("field-shape", `outputPath must be a non-blank label of at most ${maxLength} characters`, ["outputPath"]);
  }
  const label = value.trim();
  if (label === "." || label === ".." || label.includes("\0") || /[\u0000-\u001F\u007F]/.test(label) || label.includes("/") || label.includes("\\")) {
    fail("field-shape", "outputPath must be a logical filename label, not a path", ["outputPath"]);
  }
  return label;
}

export async function parseWorkflowIntake(input: unknown, workspaceRoot: string): Promise<WorkflowIntake> {
  const record = asRecord(input);
  rejectForbiddenFields(record);
  if (Object.prototype.hasOwnProperty.call(record, "testArgv")) {
    fail("argv", "workflow verification commands are server-owned and unavailable without an isolated execution profile", ["testArgv"]);
  }
  const { id, version, definition } = preflightIdentity(record);
  const parsed = RawWorkflowInputSchema.safeParse(record);
  if (!parsed.success) fail("field-shape", parsed.error.issues[0]?.message ?? "invalid workflow intake");

  const objective = parseText(parsed.data.objective, "objective", definition.maxObjectiveLength);
  const desiredResult = parseText(parsed.data.desiredResult, "desiredResult", definition.maxDesiredResultLength);
  const sourcePaths = canonicalSources(parsed.data.sourcePaths, definition, workspaceRoot);
  const outputPath = parseOutputPath(parsed.data.outputPath, definition.maxOutputPathLength);

  return {
    workflowId: id,
    version: version as typeof WORKFLOW_VERSION,
    objective,
    desiredResult,
    sourcePaths,
    ...(outputPath ? { outputPath } : {}),
  };
}
