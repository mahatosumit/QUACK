import { z } from "zod";
import type { Grant } from "../contracts/grants.js";
import type { WorkflowIntake } from "./intake.js";

export const WORKFLOW_VERSION = 1 as const;
export const WORKFLOW_IDS = ["compare-documents", "coding-repair", "source-research"] as const;
export type WorkflowId = (typeof WORKFLOW_IDS)[number];
export type WorkflowVersion = typeof WORKFLOW_VERSION;

export type WorkflowValidationCode =
  | "unknown-workflow"
  | "unsupported-version"
  | "field-shape"
  | "count"
  | "path-containment"
  | "source-existence"
  | "argv"
  | "forbidden-authority";

export interface WorkflowValidationIssue {
  code: WorkflowValidationCode;
  path: readonly (string | number)[];
  message: string;
}

export class WorkflowValidationError extends Error {
  readonly code: WorkflowValidationCode;
  readonly path: readonly (string | number)[];
  readonly issues: readonly WorkflowValidationIssue[];

  constructor(code: WorkflowValidationCode, message: string, path: readonly (string | number)[] = []) {
    super(message);
    this.name = "WorkflowValidationError";
    this.code = code;
    this.path = [...path];
    this.issues = [{ code, path: [...path], message }];
  }
}

export interface WorkflowFieldDefinition {
  readonly name: "objective" | "desiredResult" | "sourcePaths" | "outputPath";
  readonly description: string;
  readonly required: boolean;
}

export interface WorkflowDefinition {
  readonly id: WorkflowId;
  readonly version: WorkflowVersion;
  readonly label: string;
  readonly minSourcePaths: number;
  readonly maxSourcePaths: number;
  readonly maxObjectiveLength: number;
  readonly maxDesiredResultLength: number;
  readonly maxOutputPathLength: number;
  readonly outputFormat: "markdown";
  readonly outputInstructions: string;
  readonly fields: readonly WorkflowFieldDefinition[];
}

export interface WorkflowGrantSpec {
  capability: string;
  constraints: Grant["constraints"];
  expiresAt: string | null;
}

const commonFields: readonly WorkflowFieldDefinition[] = Object.freeze([
  { name: "objective", description: "The decision, question, or problem to address.", required: true },
  { name: "desiredResult", description: "The concise result the operator wants returned.", required: true },
  { name: "sourcePaths", description: "Existing individual files inside the active workspace.", required: true },
  { name: "outputPath", description: "An optional logical Markdown output label.", required: false },
]);
const definitions: Readonly<Record<WorkflowId, WorkflowDefinition>> = Object.freeze({
  "compare-documents": Object.freeze({
    id: "compare-documents",
    version: WORKFLOW_VERSION,
    label: "Compare documents",
    minSourcePaths: 2,
    maxSourcePaths: 5,
    maxObjectiveLength: 4000,
    maxDesiredResultLength: 2000,
    maxOutputPathLength: 128,
    outputFormat: "markdown",
    outputInstructions: "Return a bounded Markdown comparison with source references, differences, missing terms, assumptions, and questions to resolve. Do not invent absent prices, terms, or conclusions.",
    fields: commonFields,
  }),
  "coding-repair": Object.freeze({
    id: "coding-repair",
    version: WORKFLOW_VERSION,
    label: "Fix a coding issue",
    minSourcePaths: 0,
    maxSourcePaths: 8,
    maxObjectiveLength: 4000,
    maxDesiredResultLength: 2000,
    maxOutputPathLength: 128,
    outputFormat: "markdown",
    outputInstructions: "Return a bounded Markdown handoff that distinguishes runtime-recorded file changes from model-authored explanation. This workflow does not execute client-supplied repository commands in local mode; do not claim test results that are not present in runtime evidence.",
    fields: Object.freeze([
      ...commonFields,
    ]),
  }),
  "source-research": Object.freeze({
    id: "source-research",
    version: WORKFLOW_VERSION,
    label: "Research supplied sources",
    minSourcePaths: 1,
    maxSourcePaths: 10,
    maxObjectiveLength: 4000,
    maxDesiredResultLength: 2000,
    maxOutputPathLength: 128,
    outputFormat: "markdown",
    outputInstructions: "Return a bounded Markdown brief separating sourced findings, interpretations, contradictions, and unanswered questions. Do not claim exhaustive external research or independent source validation.",
    fields: commonFields,
  }),
});

export const WorkflowIdSchema = z.enum(WORKFLOW_IDS);

export function getWorkflowDefinition(id: WorkflowId, version: number): WorkflowDefinition {
  if (!WORKFLOW_IDS.includes(id as WorkflowId)) {
    throw new WorkflowValidationError("unknown-workflow", `unknown workflow ID: ${String(id)}`, ["workflowId"]);
  }
  if (version !== WORKFLOW_VERSION) {
    throw new WorkflowValidationError("unsupported-version", `unsupported version ${String(version)} for workflow ${id}`, ["version"]);
  }
  return definitions[id];
}

/** Server-owned authority policy for structured workflows. */
export function deriveWorkflowEnvelope(
  intake: WorkflowIntake,
  definition: WorkflowDefinition,
  beforeHashes: readonly { path: string; sha256: string }[] = [],
): WorkflowGrantSpec[] {
  const expiresAt = new Date(Date.now() + 4 * 3_600_000).toISOString();
  // Keep the brand in one policy boundary; the values were canonicalized by intake.
  const selectedPaths = intake.sourcePaths as unknown as NonNullable<Grant["constraints"]["paths"]>;
  if (definition.id === "coding-repair") {
    const grants: WorkflowGrantSpec[] = [
      { capability: "search", constraints: { exactPaths: selectedPaths }, expiresAt },
      {
        capability: "fs",
        constraints: {
          exactPaths: selectedPaths,
          mustExistHashes: beforeHashes as never,
        },
        expiresAt,
      },
      { capability: "artifact", constraints: {}, expiresAt },
    ];
    return grants;
  }

  return [
    { capability: "search", constraints: { exactPaths: selectedPaths }, expiresAt },
    { capability: "doc_parse", constraints: { exactPaths: selectedPaths }, expiresAt },
    { capability: "artifact", constraints: {}, expiresAt },
  ];
}
