// FORGE Model Capability Registry
// A data-driven, provenance-labelled view of the models available to the
// system. It exists to make routing decisions explicit and inspectable:
// capability claims are only trusted when their source is known, and a model
// with unknown metadata is never silently treated as capable.

import { z } from "zod";

export const TaskCategorySchema = z.enum([
  "coding",
  "research",
  "engineering",
  "analysis",
  "business",
  "documentation",
  "automation",
  "auditing",
  "other",
]);
export type TaskCategory = z.infer<typeof TaskCategorySchema>;

export const CapabilityEvidenceSchema = z.enum(["verified", "declared", "unknown"]);
export type CapabilityEvidence = z.infer<typeof CapabilityEvidenceSchema>;

export const ModelProfileSchema = z
  .object({
    id: z.string().min(1).max(200),
    provider: z.string().min(1).max(64),
    displayName: z.string().min(1).max(200),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    locality: z.enum(["local", "cloud"]),
    capabilities: z
      .object({
        toolCalling: CapabilityEvidenceSchema,
        structuredOutput: z.enum(["high", "medium", "low", "unknown"]),
        vision: z.boolean(),
        reasoning: z.boolean(),
      })
      .strict(),
    /** 0–5; an absent dimension means "not measured", never "bad". */
    strengths: z
      .object({
        coding: z.number().min(0).max(5).optional(),
        reasoning: z.number().min(0).max(5).optional(),
        research: z.number().min(0).max(5).optional(),
        speed: z.number().min(0).max(5).optional(),
        costEfficiency: z.number().min(0).max(5).optional(),
      })
      .strict(),
    cost: z
      .object({
        inputPer1M: z.number().nonnegative().optional(),
        outputPer1M: z.number().nonnegative().optional(),
      })
      .strict(),
    latency: z.enum(["fast", "medium", "slow", "unknown"]),
    availability: z.enum(["available", "configured", "unverified", "unavailable"]),
    provenance: z.enum(["measured", "documented", "configured", "declared"]),
  })
  .strict();
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export interface ModelRequirements {
  readonly category: TaskCategory;
  readonly needsToolCalling?: boolean;
  readonly needsStructuredOutput?: boolean;
  readonly needsVision?: boolean;
  readonly minContextTokens?: number;
  readonly preferLocal?: boolean;
  readonly maxInputCostPer1M?: number;
}

export interface ModelSelection {
  readonly profile: ModelProfile;
  readonly score: number;
  readonly reasons: readonly string[];
}

const CATEGORY_STRENGTH: Record<TaskCategory, keyof ModelProfile["strengths"] | null> = {
  coding: "coding",
  research: "research",
  engineering: "reasoning",
  analysis: "reasoning",
  business: "reasoning",
  documentation: "reasoning",
  automation: "coding",
  auditing: "reasoning",
  other: null,
};

export class ModelCapabilityRegistry {
  private readonly profiles = new Map<string, ModelProfile>();

  register(raw: ModelProfile): ModelProfile {
    const profile = ModelProfileSchema.parse(raw);
    this.profiles.set(profile.id, profile);
    return profile;
  }

  get(id: string): ModelProfile | undefined {
    return this.profiles.get(id);
  }

  list(): ModelProfile[] {
    return Array.from(this.profiles.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Rank models for a task. Hard requirements filter; the rest is a transparent
   * weighted score with the reasons recorded next to it. Models with unknown
   * metadata are still listed when nothing harder excludes them, but score
   * lower than an equally-matching model with verified metadata.
   */
  select(req: ModelRequirements): ModelSelection[] {
    const out: ModelSelection[] = [];
    for (const profile of this.profiles.values()) {
      if (profile.availability === "unavailable") continue;
      if (req.needsToolCalling && profile.capabilities.toolCalling !== "verified") continue;
      if (req.needsStructuredOutput && profile.capabilities.structuredOutput === "unknown") continue;
      if (req.needsVision && !profile.capabilities.vision) continue;
      if (req.minContextTokens && (profile.contextWindow === undefined || profile.contextWindow < req.minContextTokens)) continue;
      if (req.maxInputCostPer1M !== undefined) {
        const cost = profile.cost.inputPer1M;
        // Unknown cost cannot be proven to satisfy a cost cap.
        if (cost === undefined || cost > req.maxInputCostPer1M) continue;
      }

      const reasons: string[] = [];
      let score = 0;
      const strengthKey = CATEGORY_STRENGTH[req.category];
      const strength = strengthKey ? profile.strengths[strengthKey] : undefined;
      if (strength !== undefined) {
        score += strength * 10;
        reasons.push(`${strengthKey} strength ${strength}/5`);
      }
      if (profile.availability === "available") {
        score += 10;
        reasons.push("availability verified");
      } else if (profile.availability === "configured") {
        score += 4;
        reasons.push("configured but not probed");
      }
      if (profile.provenance === "measured") {
        score += 5;
        reasons.push("measured provenance");
      } else if (profile.provenance === "declared") {
        score -= 5;
        reasons.push("declared provenance (unverified)");
      }
      if (req.preferLocal) {
        if (profile.locality === "local") {
          score += 15;
          reasons.push("local execution preferred");
        } else {
          score -= 5;
          reasons.push("cloud model under local preference");
        }
      }
      if (profile.latency === "fast") {
        score += 3;
        reasons.push("fast latency");
      } else if (profile.latency === "slow") {
        score -= 3;
        reasons.push("slow latency");
      }
      const costEff = profile.strengths.costEfficiency;
      if (costEff !== undefined) {
        score += costEff;
        reasons.push(`cost efficiency ${costEff}/5`);
      }
      if (req.needsStructuredOutput && profile.capabilities.structuredOutput !== "unknown") {
        score += profile.capabilities.structuredOutput === "high" ? 4 : profile.capabilities.structuredOutput === "medium" ? 2 : 0;
        reasons.push(`structured output ${profile.capabilities.structuredOutput}`);
      }

      out.push({ profile, score, reasons });
    }
    return out.sort((a, b) => b.score - a.score || a.profile.id.localeCompare(b.profile.id));
  }

  /** Load profiles from a JSON document: either an array or `{ "models": [...] }`. */
  loadJson(raw: unknown): ModelProfile[] {
    const list = Array.isArray(raw)
      ? raw
      : typeof raw === "object" && raw !== null && Array.isArray((raw as { models?: unknown }).models)
        ? ((raw as { models: unknown[] }).models)
        : null;
    if (list === null) throw new Error("model registry JSON must be an array or { models: [...] }");
    return list.map((entry) => this.register(entry as ModelProfile));
  }
}
