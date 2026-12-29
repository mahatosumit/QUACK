// FORGE Task Classifier
// Deterministic intake: turns a natural-language goal into an explicit,
// inspectable classification (category, complexity, risk, approval need,
// required capabilities, suggested harnesses). No model call is required, so
// classification is reproducible and testable; a model-assisted classifier can
// later be layered on top without changing this contract.

import { z } from "zod";
import { TaskCategorySchema, type TaskCategory } from "../models/capability-registry.js";

export const ComplexitySchema = z.enum(["trivial", "moderate", "complex"]);
export const RiskSchema = z.enum(["low", "guarded", "restricted"]);

export const TaskClassificationSchema = z
  .object({
    category: TaskCategorySchema,
    complexity: ComplexitySchema,
    risk: RiskSchema,
    requiresApproval: z.boolean(),
    requiresNetwork: z.boolean(),
    requiresTools: z.boolean(),
    multiStep: z.boolean(),
    suggestedHarnesses: z.array(z.string().min(1)).min(1),
    signals: z.array(z.string().min(1)),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type TaskClassification = z.infer<typeof TaskClassificationSchema>;

interface CategoryRule {
  readonly category: TaskCategory;
  readonly strong: readonly string[];
  readonly weak: readonly string[];
}

const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    category: "coding",
    strong: ["implement", "refactor", "fix bug", "unit test", "compile", "typescript", "python", "function", "component", "api endpoint", "migrate", "debug"],
    weak: ["code", "test", "repo", "repository", "commit", "pull request", "pr "],
  },
  {
    category: "research",
    strong: ["research", "survey", "literature", "compare sources", "cite", "citations", "find papers", "market scan", "investigate"],
    weak: ["search", "web", "sources", "study", "paper"],
  },
  {
    category: "engineering",
    strong: ["pcb", "schematic", "cad", "mechanical", "thermal", "fea", "simulate", "firmware", "datasheet", "bom", "design review", "circuit"],
    weak: ["hardware", "engineering", "part", "component", "drawing"],
  },
  {
    category: "analysis",
    strong: ["analyze", "analyse", "audit data", "metrics", "benchmark", "profile", "root cause", "data set", "dataset"],
    weak: ["report", "chart", "trend", "statistics"],
  },
  {
    category: "business",
    strong: ["pricing", "revenue", "customer", "market entry", "business plan", "go to market", "gtm", "invoice", "budget", "proposal"],
    weak: ["strategy", "product", "sales", "launch"],
  },
  {
    category: "documentation",
    strong: ["document", "readme", "architecture doc", "write docs", "user guide", "changelog", "specification"],
    weak: ["explain", "summary", "notes", "adr"],
  },
  {
    category: "automation",
    strong: ["automate", "cron", "scheduler", "pipeline", "workflow", "script that watches", "recurring", "webhook"],
    weak: ["script", "batch", "loop", "monitor"],
  },
  {
    category: "auditing",
    strong: ["security audit", "pentest", "vulnerability", "threat model", "compliance", "code review", "red team", "cve"],
    weak: ["audit", "review", "security", "harden"],
  },
];

/** Actions requiring explicit human authorization (mission autonomy policy). */
const RESTRICTED_PATTERNS: ReadonlyArray<{ re: RegExp; signal: string }> = [
  { re: /\brm\s+-rf\b|\bdelete\b.*\b(repo|repository|database|data)\b|\bdrop\s+table\b|\bformat\s+(disk|drive)\b/i, signal: "destructive data operation" },
  { re: /\bpublish\b|\bdeploy\b.*\bprod|\bpush\b.*\b(remote|origin)\b|\brelease\b.*\bpublic\b/i, signal: "external publication or production change" },
  { re: /\b(send|email|post|tweet|message)\b.*\b(customer|client|user|team|public)\b/i, signal: "external communication" },
  { re: /\bpurchase\b|\bbuy\b|\bpayment\b|\bspend\b|\bsubscribe\b/i, signal: "spending money" },
  { re: /\bcredential|\bsecret|\bapi\s*key|\btoken\b.*\b(rotate|expose|print)\b/i, signal: "credential access" },
  { re: /\bchmod\b|\bfirewall\b|\bsecurity policy\b|\biam\b|\bpermission.*policy\b/i, signal: "security policy change" },
  { re: /\bfirmware\b.*\bflash\b|\bactuate\b|\brobot\b.*\bmove\b|\bprint\b.*\bpart\b/i, signal: "physical actuation" },
];

const GUARDED_PATTERNS: ReadonlyArray<{ re: RegExp; signal: string }> = [
  { re: /\binstall\b|\bnpm\s+i\b|\bpip\s+install\b|\bapt\s+install\b/i, signal: "dependency installation" },
  { re: /\bdocker\b|\bcontainer\b|\bdeploy\b/i, signal: "container or deployment action" },
  { re: /\bgit\s+(push|reset|clean)\b|\bforce[- ]push\b/i, signal: "git history mutation" },
  { re: /\bhttp\b|\bapi\b|\bweb\b|\bfetch\b|\bdownload\b/i, signal: "network access" },
];

const MULTI_STEP_PATTERNS: ReadonlyArray<RegExp> = [
  /\bthen\b/i,
  /\bafter that\b/i,
  /\bfirst\b.*\bsecond\b/is,
  /\band\b.*\balso\b/i,
  /\b\d+\.\s/,
  /\bstep\s*\d/i,
];

function normalize(goal: string): string {
  return goal.toLowerCase().replace(/\s+/g, " ").trim();
}

function scoreCategory(text: string, rule: CategoryRule): { score: number; hits: string[] } {
  let score = 0;
  const hits: string[] = [];
  for (const keyword of rule.strong) {
    if (text.includes(keyword)) {
      score += 3;
      hits.push(keyword);
    }
  }
  for (const keyword of rule.weak) {
    if (text.includes(keyword)) {
      score += 1;
      hits.push(keyword);
    }
  }
  return { score, hits };
}

function suggestedHarnesses(category: TaskCategory): string[] {
  switch (category) {
    case "coding":
    case "engineering":
      return ["opencode", "pi"];
    case "automation":
      return ["pi", "opencode"];
    case "research":
      return ["opencode", "local-llama"];
    case "analysis":
    case "documentation":
      return ["local-llama", "opencode"];
    case "auditing":
      return ["opencode", "pi"];
    case "business":
      return ["opencode", "local-llama"];
    default:
      return ["opencode", "local-llama"];
  }
}

export function classifyTask(goal: string): TaskClassification {
  if (typeof goal !== "string" || goal.trim().length === 0) {
    throw new Error("classifyTask requires a non-empty goal");
  }
  const text = normalize(goal);
  const signals: string[] = [];

  const scored = CATEGORY_RULES.map((rule) => ({ rule, ...scoreCategory(text, rule) }));
  scored.sort((a, b) => b.score - a.score || a.rule.category.localeCompare(b.rule.category));
  const top = scored[0]!;
  const second = scored[1];
  const category: TaskCategory = top.score > 0 ? top.rule.category : "other";
  if (top.score > 0) signals.push(`${category} keywords: ${top.hits.slice(0, 5).join(", ")}`);

  const total = scored.reduce((acc, s) => acc + s.score, 0);
  const confidence = total === 0 ? 0.3 : Math.min(0.95, Math.max(0.4, top.score / total));

  let risk: z.infer<typeof RiskSchema> = "low";
  for (const { re, signal } of RESTRICTED_PATTERNS) {
    if (re.test(goal)) {
      risk = "restricted";
      signals.push(`restricted: ${signal}`);
    }
  }
  if (risk !== "restricted") {
    for (const { re, signal } of GUARDED_PATTERNS) {
      if (re.test(goal)) {
        risk = "guarded";
        signals.push(`guarded: ${signal}`);
      }
    }
  }

  const multiStep =
    MULTI_STEP_PATTERNS.some((re) => re.test(goal)) ||
    (second !== undefined && second.score >= 3 && top.score >= 3) ||
    goal.length > 400;
  if (multiStep) signals.push("multi-step structure detected");

  const complexity: z.infer<typeof ComplexitySchema> = multiStep || goal.length > 400 ? "complex" : goal.length > 120 || top.score >= 6 ? "moderate" : "trivial";

  const requiresNetwork = /\b(web|http|api|fetch|download|search online|browse|url)\b/i.test(goal);
  const requiresTools = category !== "other" || requiresNetwork;

  return TaskClassificationSchema.parse({
    category,
    complexity,
    risk,
    requiresApproval: risk === "restricted",
    requiresNetwork,
    requiresTools,
    multiStep,
    suggestedHarnesses: suggestedHarnesses(category),
    signals,
    confidence: Math.round(confidence * 100) / 100,
  });
}
