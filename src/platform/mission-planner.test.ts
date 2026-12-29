import test from "node:test";
import assert from "node:assert/strict";
import { ok } from "../core/types.js";
import { TaskGraphExecutor } from "../engine/task-graph.js";
import { MissionPlanner, type PlannerOptions } from "./mission-planner.js";

const tools = [{ id: "fixture.read", name: "Read fixture", description: "Read fixture", inputSchema: {}, requiredCapabilities: ["workspace.read"] }];

function planner(nodes: unknown[]): MissionPlanner {
  const modelRuntime: NonNullable<PlannerOptions["modelRuntime"]> = {
    async generate(request) {
      assert.match(request.system ?? "", /Maximum 4 nodes/);
      assert.match(request.prompt, /Read fixture/);
      return ok({
        id: "fixture", providerId: "fixture", model: "fixture", text: JSON.stringify({ nodes }),
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, latencyMs: 0, fallbackUsed: false,
      });
    },
  };
  return new MissionPlanner({ modelRuntime, tools, agents: [], maxNodes: 4 });
}

const read = { id: "read", name: "Read", description: "Read fixture", tools: ["fixture.read"] };

test("model plan preserves forward dependencies and initializes executable graph state", async () => {
  const outcome = await planner([{ ...read, id: "later", dependencies: ["read"] }, read]).createPlan("Read fixture");
  assert.ok(outcome.plan, outcome.error);
  const graph = outcome.plan.taskGraph;
  assert.deepEqual(graph.edges, [{ from: "read", to: "later" }]);
  assert.deepEqual(new TaskGraphExecutor(graph).getReadyNodes().map(node => node.id), ["read"]);
  assert.equal(graph.nodes[1].name, "Read");
  assert.equal(graph.nodes[1].retryCount, 0);
});

test("planner rejects malformed dependencies and invocations outside a node's declared tools", async () => {
  for (const node of [
    { ...read, dependencies: "read" },
    { ...read, dependencies: ["read"] },
    { ...read, tools: [], toolInvocations: [{ toolId: "fixture.read", input: {} }] },
    { ...read, toolInvocations: [{ toolId: "fixture.read", input: [] }] },
  ]) {
    assert.equal((await planner([node]).createPlan("Read fixture")).success, false);
  }
});

test("deterministic plan produces initialized graph nodes without a model", async () => {
  const outcome = await new MissionPlanner({ agents: [], tools: [] }).createPlan("Inspect workspace");
  assert.ok(outcome.plan, outcome.error);
  const [first] = new TaskGraphExecutor(outcome.plan.taskGraph).getReadyNodes();
  assert.equal(first.name, "Analyze workspace");
  assert.equal(first.retryPolicy.baseDelayMs, 1000);
});
