// test/models/capability-registry.test.ts
// Model capability registry: schema validation, hard-requirement filtering,
// transparent ranking, and refusal to treat unknown metadata as capability.

import test from "node:test";
import assert from "node:assert/strict";
import { ModelCapabilityRegistry, type ModelProfile } from "../../src/models/capability-registry.js";

function profile(overrides: Partial<ModelProfile> & { id: string }): ModelProfile {
  return {
    provider: "test",
    displayName: overrides.id,
    locality: "cloud",
    capabilities: { toolCalling: "unknown", structuredOutput: "unknown", vision: false, reasoning: false },
    strengths: {},
    cost: {},
    latency: "unknown",
    availability: "configured",
    provenance: "configured",
    ...overrides,
  } as ModelProfile;
}

test("registry: rejects malformed profiles at the boundary", () => {
  const registry = new ModelCapabilityRegistry();
  assert.throws(() => registry.register(profile({ id: "x", locality: "mars" as never })), /locality|invalid/i);
});

test("registry: tool-calling requirement excludes unverified models", () => {
  const registry = new ModelCapabilityRegistry();
  registry.register(profile({ id: "verified", capabilities: { toolCalling: "verified", structuredOutput: "high", vision: false, reasoning: true } }));
  registry.register(profile({ id: "declared", capabilities: { toolCalling: "declared", structuredOutput: "high", vision: false, reasoning: true } }));
  registry.register(profile({ id: "unknown" }));
  const ranked = registry.select({ category: "coding", needsToolCalling: true });
  assert.deepEqual(ranked.map((r) => r.profile.id), ["verified"]);
});

test("registry: vision and context requirements are hard filters", () => {
  const registry = new ModelCapabilityRegistry();
  registry.register(profile({ id: "small", contextWindow: 8_000 }));
  registry.register(profile({ id: "big", contextWindow: 200_000 }));
  registry.register(profile({ id: "seeing", contextWindow: 200_000, capabilities: { toolCalling: "unknown", structuredOutput: "unknown", vision: true, reasoning: false } }));
  assert.deepEqual(registry.select({ category: "other", minContextTokens: 100_000 }).map((r) => r.profile.id), ["big", "seeing"]);
  assert.deepEqual(registry.select({ category: "other", needsVision: true }).map((r) => r.profile.id), ["seeing"]);
});

test("registry: unknown cost cannot satisfy a cost cap", () => {
  const registry = new ModelCapabilityRegistry();
  registry.register(profile({ id: "unknown-cost" }));
  registry.register(profile({ id: "cheap", cost: { inputPer1M: 0.1, outputPer1M: 0.2 } }));
  registry.register(profile({ id: "pricey", cost: { inputPer1M: 50 } }));
  assert.deepEqual(
    registry.select({ category: "other", maxInputCostPer1M: 1 }).map((r) => r.profile.id),
    ["cheap"],
  );
});

test("registry: measured metadata and local preference rank higher", () => {
  const registry = new ModelCapabilityRegistry();
  registry.register(profile({ id: "cloud-declared", provenance: "declared", strengths: { coding: 3 } }));
  registry.register(profile({ id: "cloud-measured", provenance: "measured", strengths: { coding: 3 }, availability: "available" }));
  registry.register(profile({ id: "local-measured", locality: "local", provenance: "measured", strengths: { coding: 3 }, availability: "available" }));
  const ranked = registry.select({ category: "coding", preferLocal: true });
  assert.equal(ranked[0]?.profile.id, "local-measured");
  assert.ok(ranked.findIndex((r) => r.profile.id === "cloud-measured") < ranked.findIndex((r) => r.profile.id === "cloud-declared"));
});

test("registry: unavailable models are never selected", () => {
  const registry = new ModelCapabilityRegistry();
  registry.register(profile({ id: "down", availability: "unavailable" }));
  assert.deepEqual(registry.select({ category: "other" }), []);
});

test("registry: loadJson accepts arrays and { models } documents", () => {
  const registry = new ModelCapabilityRegistry();
  registry.loadJson([profile({ id: "a" })]);
  registry.loadJson({ models: [profile({ id: "b" })] });
  assert.deepEqual(registry.list().map((p) => p.id), ["a", "b"]);
  assert.throws(() => registry.loadJson({ nope: true }), /array or \{ models/);
});
