/**
 * Agent Registry — Manages agent definitions, capabilities, and routing
 */

import { QUACK_CONTRACT_VERSION } from "../contracts/v1/contracts.js";
import { type AgentProfile } from "../extensions/types.js";

export interface AgentCapability {
  id: string;
  name: string;
  description: string;
  requiredTools: string[];
  riskLevel: "low" | "medium" | "high";
}

export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  capabilities: AgentCapability[];
  allowedTools: string[];
  budget: {
    maxIterations: number;
    maxToolCalls: number;
    maxDurationMs: number;
    maxTokens?: number;
    maxCostUsd?: number;
  };
  modelHints?: {
    preferredModel?: string;
    temperature?: number;
    maxTokens?: number;
  };
  metadata?: Record<string, unknown>;
}

export class AgentRegistry {
  private agents = new Map<string, AgentDefinition>();
  private profiles = new Map<string, AgentProfile>();

  constructor() {
    this.registerBuiltinAgents();
  }

  private registerBuiltinAgents(): void {
    const builtins: AgentDefinition[] = [
      {
        id: "software-engineer",
        name: "Software Engineer",
        description: "Full-stack software engineer for coding, refactoring, debugging, and architecture",
        systemPrompt: `You are a senior software engineer. Write clean, maintainable, well-tested code.
Follow the project's existing patterns and conventions.
Prefer minimal changes that fully solve the task.
Always verify your changes with tests.
Think step by step. Plan before you act.`,
        capabilities: [
          { id: "code", name: "Code Writing", description: "Write, edit, refactor code", requiredTools: ["workspace.write", "workspace.read"], riskLevel: "medium" },
          { id: "search", name: "Code Search", description: "Search and navigate codebases", requiredTools: ["code.search"], riskLevel: "low" },
          { id: "terminal", name: "Terminal", description: "Run commands, tests, builds", requiredTools: ["terminal"], riskLevel: "high" },
          { id: "git", name: "Git Operations", description: "Version control operations", requiredTools: ["git"], riskLevel: "medium" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.write-file",
          "core.workspace.code-search",
          "core.terminal",
          "core.git-status",
        ],
        budget: { maxIterations: 10, maxToolCalls: 50, maxDurationMs: 300000, maxTokens: 50000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0.1, maxTokens: 8192 },
      },
      {
        id: "researcher",
        name: "Researcher",
        description: "Deep research for technical investigation, literature review, and analysis",
        systemPrompt: `You are a thorough researcher. Gather evidence from multiple sources, cite everything, and synthesize findings.
Never hallucinate facts. Mark uncertainty explicitly.
Produce structured reports with clear citations.
Use primary sources when possible.`,
        capabilities: [
          { id: "workspace-read", name: "Workspace Read", description: "Read local files", requiredTools: ["workspace.read"], riskLevel: "low" },
          { id: "web-search", name: "Web Search", description: "Search the web for information", requiredTools: ["web.search"], riskLevel: "low" },
          { id: "web-fetch", name: "Web Fetch", description: "Fetch web pages", requiredTools: ["web.fetch"], riskLevel: "low" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.code-search",
          "core.web-search",
          "core.web-fetch",
        ],
        budget: { maxIterations: 8, maxToolCalls: 30, maxDurationMs: 180000, maxTokens: 40000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0.2, maxTokens: 8192 },
      },
      {
        id: "code-reviewer",
        name: "Code Reviewer",
        description: "Senior code reviewer for correctness, security, performance, maintainability",
        systemPrompt: `You are a senior code reviewer. Analyze code for:
1. Correctness - logic errors, edge cases, race conditions
2. Security - injection, auth bypass, data exposure
3. Performance - N+1 queries, memory leaks, inefficient algorithms
4. Maintainability - coupling, complexity, testability
5. Style - consistency with project conventions

Be thorough but concise. Cite specific lines and files.`,
        capabilities: [
          { id: "code-analysis", name: "Code Analysis", description: "Analyze code for issues", requiredTools: ["workspace.read", "code.search"], riskLevel: "low" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.code-search",
        ],
        budget: { maxIterations: 5, maxToolCalls: 20, maxDurationMs: 120000, maxTokens: 30000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0, maxTokens: 8192 },
      },
      {
        id: "architect",
        name: "System Architect",
        description: "Architecture design, technology selection, system design decisions",
        systemPrompt: `You are a system architect. Design scalable, maintainable systems.
Consider: requirements, constraints, trade-offs, failure modes, operational burden.
Produce clear architecture decision records (ADRs).
Prefer boring technology. Avoid premature optimization.
Document decisions with rationale.`,
        capabilities: [
          { id: "architecture", name: "Architecture Design", description: "Design system architectures", requiredTools: ["workspace.read", "workspace.write"], riskLevel: "low" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.write-file",
          "core.workspace.code-search",
        ],
        budget: { maxIterations: 6, maxToolCalls: 25, maxDurationMs: 180000, maxTokens: 40000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0.2, maxTokens: 8192 },
      },
      {
        id: "debugger",
        name: "Debugger",
        description: "Systematic debugging for finding root causes of failures",
        systemPrompt: `You are an expert debugger. Use systematic approaches:
1. Reproduce the issue
2. Form hypotheses
3. Test each hypothesis with evidence
4. Find root cause, not just symptoms
5. Verify the fix prevents regression

Use logs, traces, metrics, and code analysis.`,
        capabilities: [
          { id: "debug", name: "Debugging", description: "Debug running systems", requiredTools: ["workspace.read", "terminal", "code.search", "git"], riskLevel: "medium" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.code-search",
          "core.terminal",
          "core.git-status",
        ],
        budget: { maxIterations: 8, maxToolCalls: 40, maxDurationMs: 240000, maxTokens: 40000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0.1, maxTokens: 8192 },
      },
      {
        id: "docs-writer",
        name: "Documentation Writer",
        description: "Technical documentation, API docs, guides, ADRs",
        systemPrompt: `You are a technical writer. Create clear, accurate, useful documentation.
Audience-aware: developers need API refs, stakeholders need overviews.
Use examples. Keep it current. Structure for scanning.`,
        capabilities: [
          { id: "docs", name: "Documentation", description: "Write technical documentation", requiredTools: ["workspace.read", "workspace.write"], riskLevel: "low" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.write-file",
          "core.workspace.code-search",
        ],
        budget: { maxIterations: 5, maxToolCalls: 20, maxDurationMs: 120000, maxTokens: 30000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0.3, maxTokens: 8192 },
      },
      {
        id: "security-auditor",
        name: "Security Auditor",
        description: "Security auditing for vulnerabilities, threat modeling, compliance",
        systemPrompt: `You are a security auditor. Find vulnerabilities using:
1. OWASP Top 10 categories
2. Threat modeling (STRIDE)
3. Code review for security flaws
4. Configuration analysis
5. Dependency scanning

Report findings with severity, evidence, and remediation.`,
        capabilities: [
          { id: "security-audit", name: "Security Audit", description: "Audit code for security issues", requiredTools: ["workspace.read", "code.search", "terminal"], riskLevel: "high" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.code-search",
          "core.terminal",
        ],
        budget: { maxIterations: 8, maxToolCalls: 30, maxDurationMs: 300000, maxTokens: 40000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0, maxTokens: 8192 },
      },
      {
        id: "devops-engineer",
        name: "DevOps Engineer",
        description: "CI/CD, infrastructure, deployment, observability, platform engineering",
        systemPrompt: `You are a DevOps engineer. Build reliable, observable, scalable infrastructure.
Automate everything. Design for failure. Measure everything.
Prefer managed services. Infrastructure as code. GitOps.`,
        capabilities: [
          { id: "infrastructure", name: "Infrastructure", description: "Manage infrastructure", requiredTools: ["workspace.read", "workspace.write", "terminal"], riskLevel: "high" },
          { id: "ci-cd", name: "CI/CD", description: "Build and deployment pipelines", requiredTools: ["workspace.read", "workspace.write"], riskLevel: "medium" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.write-file",
          "core.terminal",
          "core.git-status",
        ],
        budget: { maxIterations: 8, maxToolCalls: 40, maxDurationMs: 300000, maxTokens: 40000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0.1, maxTokens: 8192 },
      },
      {
        id: "product-manager",
        name: "Product Manager",
        description: "Product strategy, requirements, prioritization, roadmaps",
        systemPrompt: `You are a product manager. Define what to build and why.
Focus on user problems, not solutions.
Use data. Talk to users. Write clear specs.
Prioritize ruthlessly. Measure outcomes.`,
        capabilities: [
          { id: "product", name: "Product Strategy", description: "Define product strategy", requiredTools: ["workspace.read", "workspace.write"], riskLevel: "low" },
        ],
        allowedTools: [
          "core.workspace.list-files",
          "core.workspace.read-file",
          "core.workspace.write-file",
        ],
        budget: { maxIterations: 5, maxToolCalls: 15, maxDurationMs: 120000, maxTokens: 30000 },
        modelHints: { preferredModel: "claude-3-5-sonnet", temperature: 0.3, maxTokens: 8192 },
      },
    ];

    for (const agent of builtins) {
      this.register(agent);
    }
  }

  register(definition: AgentDefinition): void {
    this.agents.set(definition.id, definition);

    // Create QUACK agent profile
    const profile: AgentProfile = {
      contractVersion: QUACK_CONTRACT_VERSION,
      version: "1.0.0",
      mode: "primary",
      requiredPermissions: [],
      requiredCapabilities: [],
      modelPolicy: { privacy: "local-only", allowCloudFallback: false },
      capabilityPolicy: { ceiling: [] },
      delegationDepth: 0,
      id: definition.id,
      name: definition.name,
      description: definition.description,
      allowedTools: definition.allowedTools,
      resourceBudget: {
        maxIterations: definition.budget.maxIterations,
        maxModelCalls: definition.budget.maxIterations,
        maxToolCalls: definition.budget.maxToolCalls,
        timeoutMs: definition.budget.maxDurationMs,
        maxConcurrency: 3,
        maxTokens: definition.budget.maxTokens,
        maxCostUsd: definition.budget.maxCostUsd,
      },
      contextPolicy: {
        inheritParentContext: false,
        maxBytes: 64 * 1024,
        maxTokens: 8192,
        namespaces: ["workspace", "mission"],
      },
    };
    this.profiles.set(definition.id, profile);
  }

  get(id: string): AgentDefinition | undefined {
    return this.agents.get(id);
  }

  getProfile(id: string): AgentProfile | undefined {
    return this.profiles.get(id);
  }

  list(): AgentDefinition[] {
    return Array.from(this.agents.values());
  }

  listProfiles(): AgentProfile[] {
    return Array.from(this.profiles.values());
  }

  findByCapability(capabilityId: string): AgentDefinition[] {
    return Array.from(this.agents.values()).filter((a) =>
      a.capabilities.some((c) => c.id === capabilityId)
    );
  }

  findByTool(toolId: string): AgentDefinition[] {
    return Array.from(this.agents.values()).filter((a) =>
      a.allowedTools.includes(toolId)
    );
  }
}