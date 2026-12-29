/**
 * Mission Planner — Model-driven planning replacing keyword-regex planner
 *
 * Uses LLMs to generate structured task graphs from natural language goals.
 * Integrates with QUACK's capability system for governed execution.
 */

import { type ModelRuntime } from "../models/runtime.js";
import { type ToolInvocation } from "../tools/tool.js";
import { type Plan, type TaskGraph, type RiskEstimate, type CostEstimate } from "../engine/types.js";
import { TaskGraphBuilder } from "../engine/task-graph.js";
import { createId, now, type JsonObject, type JsonValue } from "../core/types.js";

export interface PlannerOptions {
  /** Model runtime for generating plans */
  modelRuntime?: Pick<ModelRuntime, "generate">;
  /** Available tools with their schemas */
  tools: Array<{
    id: string;
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    requiredCapabilities: string[];
  }>;
  /** Available agent profiles */
  agents: Array<{
    id: string;
    name: string;
    description: string;
    allowedTools: string[];
  }>;
  /** Maximum nodes in the generated graph */
  maxNodes?: number;
  /** Default timeout for tool calls */
  defaultTimeoutMs?: number;
  /** Custom system prompt for planning */
  systemPrompt?: string;
}

export interface PlanResult {
  success: boolean;
  plan?: Plan;
  error?: string;
  rawResponse?: string;
}

const DEFAULT_SYSTEM_PROMPT = `You are a mission planner for QUACK, an AI execution runtime. Your job is to convert a natural language goal into a structured task graph that can be executed by the runtime.

The runtime executes task graphs where each node:
- Declares required tools (must be from the available tool list)
- Optionally includes concrete tool invocations with validated inputs
- Has dependencies on other nodes
- Has a priority and description

Available tools will be provided with their schemas. You must only use tools from this list.

Output a JSON object with this exact structure:
{
  "nodes": [
    {
      "id": "node_1",
      "name": "Descriptive name",
      "description": "What this node does",
      "dependencies": ["node_0"],
      "priority": "high" | "medium" | "low",
      "tools": ["tool.id.1", "tool.id.2"],
      "toolInvocations": [
        {
          "toolId": "tool.id.1",
          "input": { ... },  // Must match the tool's inputSchema
          "reason": "Why this tool call is needed"
        }
      ]
    }
  ]
}

Rules:
1. Start with information gathering (list-files, code-search) for unknown codebases
2. Break complex goals into logical sequential stages
3. Include concrete toolInvocations when inputs are known statically
4. For dynamic inputs, omit toolInvocations and let the model propose at runtime
5. Maximum \${maxNodes} nodes
6. Every tool in "tools" must have a corresponding toolInvocation OR be marked as "model-proposed"
7. Dependencies must form a valid DAG (no cycles)
8. Use "high" priority for critical path nodes, "low" for optional/cleanup
`;

export class MissionPlanner {
  private options: Required<Omit<PlannerOptions, "modelRuntime">>;
  private modelRuntime?: Pick<ModelRuntime, "generate">;

  constructor(options: PlannerOptions) {
    this.options = {
      maxNodes: options.maxNodes ?? 15,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 60000,
      systemPrompt: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      tools: options.tools,
      agents: options.agents,
    };
    this.modelRuntime = options.modelRuntime;
  }

  async createPlan(goal: string, context?: string): Promise<PlanResult> {
    if (!this.modelRuntime) {
      return this.createDeterministicPlan(goal);
    }

    try {
      const systemPrompt = this.buildSystemPrompt();
      const userPrompt = this.buildUserPrompt(goal, context);

      const response = await this.modelRuntime.generate({
        prompt: userPrompt,
        system: systemPrompt,
        maxTokens: 8192,
        temperature: 0.1,
      });

      if (!response.ok) return { success: false, error: response.error.message };
      const planJson = this.extractJson(response.data.text);
      const validated = this.validatePlan(planJson);

      if (!validated.success) {
        return { success: false, error: validated.error, rawResponse: response.data.text };
      }

      const plan = this.convertToPlan(goal, validated.plan!);
      return { success: true, plan };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private buildSystemPrompt(): string {
    const toolsDesc = this.options.tools.map((t) =>
      `- ${t.id}: ${t.description}\n  Schema: ${JSON.stringify(t.inputSchema)}\n  Requires: ${t.requiredCapabilities.join(", ")}`
    ).join("\n\n");

    const agentsDesc = this.options.agents.map((a) =>
      `- ${a.id}: ${a.description} (tools: ${a.allowedTools.join(", ")})`
    ).join("\n");

    return this.options.systemPrompt
      .replace("${maxNodes}", String(this.options.maxNodes))
      .replace("Available tools will be provided", `Available tools:\n${toolsDesc}\n\nAvailable agents:\n${agentsDesc}`);
  }

  private buildUserPrompt(goal: string, context?: string): string {
    let prompt = `Goal: ${goal}`;
    if (context) {
      prompt += `\n\nContext:\n${context}`;
    }
    prompt += `\n\nGenerate a task graph to accomplish this goal.`;
    return prompt;
  }

  private extractJson(response: string): JsonValue {
    // Try to extract JSON from the response
    const jsonMatch = response.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        return JSON.parse(jsonMatch[0]);
      } catch {
        // Fall through to error
      }
    }
    throw new Error("No valid JSON found in model response");
  }

  private validatePlan(json: JsonValue): { success: boolean; plan?: PlanJson; error?: string } {
    if (!isObject(json) || !Array.isArray(json.nodes)) return { success: false, error: "Missing nodes array" };
    const nodes: PlanNodeJson[] = [];
    const declared = new Set<string>();
    if (!json.nodes.length || json.nodes.length > this.options.maxNodes) return { success: false, error: "Invalid node count" };
    for (const value of json.nodes) {
      if (!isObject(value) || !isPlanNode(value)) return { success: false, error: "Invalid node fields" };
      if (declared.has(value.id)) return { success: false, error: "Duplicate node id: " + value.id };
      declared.add(value.id);
      const known = value.tools.every(id => this.options.tools.some(tool => tool.id === id));
      if (!known || value.toolInvocations?.some(call => !value.tools.includes(call.toolId))) {
        return { success: false, error: "Unknown or undeclared tool in node " + value.id };
      }
      nodes.push(value);
    }
    for (const node of nodes) {
      if (node.dependencies?.some(id => !declared.has(id))) return { success: false, error: "Unknown dependency in node " + node.id };
    }
    // Check for cycles
    if (this.hasCycle(nodes)) {
      return { success: false, error: "Task graph contains cycles" };
    }

    return { success: true, plan: { nodes } };
  }

  private hasCycle(nodes: PlanNodeJson[]): boolean {
    const graph = new Map<string, string[]>();
    for (const node of nodes) {
      graph.set(node.id, node.dependencies ?? []);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();

    const visit = (id: string): boolean => {
      if (visited.has(id)) return false;
      if (visiting.has(id)) return true;
      visiting.add(id);
      for (const dep of graph.get(id) ?? []) {
        if (visit(dep)) return true;
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };

    for (const node of nodes) {
      if (visit(node.id)) return true;
    }
    return false;
  }

  private convertToPlan(goal: string, planJson: PlanJson): Plan {
    const builder = new TaskGraphBuilder({ description: goal });
    for (const node of planJson.nodes) {
      builder.addNode(node.id, {
        name: node.name, description: node.description, dependencies: node.dependencies,
        priority: node.priority, tools: node.tools, toolInvocations: node.toolInvocations,
        retryPolicy: { maxRetries: 2, backoff: "fixed", baseDelayMs: 1000, maxDelayMs: 1000 },
        timeoutMs: this.options.defaultTimeoutMs,
      });
    }
    const graph = builder.build();

    // Estimate risk and cost
    const risk = this.estimateRisk(graph);
    const cost = this.estimateCost(graph);

    return {
      id: createId("plan"),
      goal,
      strategy: "model-driven",
      taskGraph: graph,
      riskEstimate: risk,
      costEstimate: cost,
      requiresPermissions: this.extractRequiredPermissions(graph),
      contextSummary: `Model-driven plan with ${graph.nodes.length} nodes`,
      createdAt: now(),
    };
  }

  private estimateRisk(graph: TaskGraph): RiskEstimate {
    let level: RiskEstimate["level"] = "low";
    const factors: string[] = [];

    for (const node of graph.nodes) {
      for (const toolId of node.requiredTools) {
        const tool = this.options.tools.find((t) => t.id === toolId);
        if (tool) {
          if (tool.requiredCapabilities.some((c) => c.includes("write") || c.includes("execute") || c.includes("terminal"))) {
            level = "high";
            factors.push(`Node ${node.id} uses elevated capability: ${toolId}`);
          } else if (tool.requiredCapabilities.some((c) => c.includes("network") || c.includes("secret"))) {
            if (level !== "high") level = "medium";
            factors.push(`Node ${node.id} uses network/secret capability: ${toolId}`);
          }
        }
      }
    }

    return {
      level,
      factors: factors.length > 0 ? factors : ["No elevated capabilities required"],
      mitigation: level === "high" ? ["Requires explicit approval", "Run in isolated environment"] : [],
    };
  }

  private estimateCost(graph: TaskGraph): CostEstimate {
    const nodeCount = graph.nodes.length;
    const toolCalls = graph.nodes.reduce((sum, n) => sum + (n.toolInvocations?.length ?? 1), 0);

    return {
      estimatedTokens: nodeCount * 2000 + toolCalls * 500,
      estimatedCostUsd: (nodeCount * 2000 + toolCalls * 500) * 0.000015, // Rough estimate
      estimatedDurationMs: nodeCount * 5000 + toolCalls * 3000,
      confidence: 0.7,
    };
  }

  private extractRequiredPermissions(graph: TaskGraph): string[] {
    const perms = new Set<string>();
    for (const node of graph.nodes) {
      for (const toolId of node.requiredTools) {
        const tool = this.options.tools.find((t) => t.id === toolId);
        if (tool) {
          for (const cap of tool.requiredCapabilities) {
            perms.add(`permission.${cap}`);
          }
        }
      }
    }
    return Array.from(perms);
  }

  private createDeterministicPlan(goal: string): PlanResult {
    // Fallback to keyword-based planning when no model runtime
    const lower = goal.toLowerCase();
    const builder = new TaskGraphBuilder({ description: goal });
    const prerequisites: string[] = [];

    // Always start with workspace analysis
    const analyzeId = createId("node");
    builder.addNode(analyzeId, {
      name: "Analyze workspace",
      description: `Analyze the goal "${goal}" and gather initial context`,
      dependencies: [],
      priority: "high",
      tools: ["core.workspace.list-files"],
      toolInvocations: [{
        toolId: "core.workspace.list-files",
        input: { path: ".", depth: 2 },
        reason: "Gather bounded file listing from workspace root",
      }],
      retryPolicy: { maxRetries: 1, backoff: "fixed", baseDelayMs: 1000, maxDelayMs: 1000 },
      timeoutMs: 30000,
    });

    prerequisites.push(analyzeId);

    // Add context gathering based on goal keywords
    if (/\b(code|implement|fix|refactor|bug|feature)\b/.test(lower)) {
      const searchId = createId("node");
      prerequisites.push(searchId);
      builder.addNode(searchId, {
        name: "Search codebase",
        description: "Search for relevant code patterns",
        dependencies: [analyzeId],
        priority: "high",
        tools: ["core.workspace.code-search"],
        toolInvocations: [{
          toolId: "core.workspace.code-search",
          input: { pattern: this.searchPatternFor(goal), maxResults: 50 },
          reason: "Search workspace for goal-relevant code",
        }],
        retryPolicy: { maxRetries: 1, backoff: "fixed", baseDelayMs: 1000, maxDelayMs: 1000 },
        timeoutMs: 30000,
      });
    }

    if (/\b(test|verify|validate)\b/.test(lower)) {
      const testId = createId("node");
      builder.addNode(testId, {
        name: "Run tests",
        description: "Execute test suite to verify changes",
        dependencies: prerequisites,
        priority: "high",
        tools: ["core.terminal"],
        toolInvocations: [{
          toolId: "core.terminal",
          input: { argv: ["npm", "test"], cwd: "." },
          reason: "Run project test suite",
        }],
        retryPolicy: { maxRetries: 0, backoff: "fixed", baseDelayMs: 0, maxDelayMs: 0 },
        timeoutMs: 120000,
      });
    }

    const graph = builder.build();
    const risk = this.estimateRisk(graph);
    const cost = this.estimateCost(graph);

    return {
      success: true,
      plan: {
        id: createId("plan"),
        goal,
        strategy: "deterministic",
        taskGraph: graph,
        riskEstimate: risk,
        costEstimate: cost,
        requiresPermissions: this.extractRequiredPermissions(graph),
        contextSummary: `Deterministic plan with ${graph.nodes.length} nodes`,
        createdAt: now(),
      },
    };
  }

  private searchPatternFor(goal: string): string {
    const keywords = goal
      .toLowerCase()
      .replace(/\b(the|a|an|and|or|for|to|in|on|with|by|of|is|are|be|been|being|have|has|had|do|does|did|will|would|should|could|may|might|must|can|shall)\b/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 2)
      .slice(0, 5);
    return keywords.join("|") || ".";
  }
}

interface PlanJson {
  nodes: PlanNodeJson[];
}

interface PlanNodeJson {
  id: string;
  name: string;
  description: string;
  dependencies?: string[];
  priority?: "high" | "medium" | "low";
  tools: string[];
  toolInvocations?: ToolInvocation[];
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringList(value: JsonValue | undefined): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function isPlanNode(node: JsonObject): node is JsonObject & PlanNodeJson {
  return typeof node.id === "string" && node.id.length > 0
    && typeof node.name === "string" && typeof node.description === "string"
    && isStringList(node.tools)
    && (node.dependencies === undefined || isStringList(node.dependencies))
    && (node.priority === undefined || ["low", "medium", "high"].some(priority => priority === node.priority))
    && (node.toolInvocations === undefined || (Array.isArray(node.toolInvocations)
      && node.toolInvocations.every(call => isObject(call) && typeof call.toolId === "string"
        && isObject(call.input) && (call.reason === undefined || typeof call.reason === "string"))));
}
