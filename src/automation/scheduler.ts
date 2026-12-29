/**
 * QUACK Governed Automation Scheduler.
 *
 * A durable scheduler that turns triggers (time/interval/daily/event/condition/
 * manual) into governed mission submissions. It is deliberately NOT an
 * execution engine: every run is launched through the injected mission
 * launcher, which must use the canonical governed mission lifecycle (broker,
 * approval policy, isolation, evidence). Automation definitions carry an
 * objective and optional constraints — never permissions or raw shell
 * commands — and can never bypass the Proposal/Approval Gate.
 *
 * Persistence: `<dataDir>/automation/scheduler.json` (definitions + bounded
 * run history), written atomically (temp file + rename). Restart recovery is
 * fail-closed: a run that was RUNNING when the process died becomes
 * INTERRUPTED and is never automatically re-dispatched.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { JsonObject, JsonValue } from "../core/types.js";

export type MissedRunPolicy = "skip" | "run-once" | "catch-up";
export type TriggerSpec =
  | { readonly type: "manual" }
  | { readonly type: "interval"; readonly intervalSeconds: number; readonly startAt?: string }
  | { readonly type: "daily"; readonly time: string; readonly daysOfWeek?: readonly number[]; readonly timeZone?: string }
  | { readonly type: "event"; readonly eventType: string; readonly condition?: ConditionSpec }
  | { readonly type: "condition"; readonly intervalSeconds: number; readonly condition: ConditionSpec };

export type ConditionOperator = "exists" | "not-exists" | "equals" | "not-equals" | "gt" | "gte" | "lt" | "lte";
export interface ConditionSpec {
  readonly path: string;
  readonly operator: ConditionOperator;
  readonly value?: JsonValue;
}

export interface RetryPolicy {
  readonly maxRetries: number;
  readonly backoffMs: number;
  readonly backoffMultiplier?: number;
  readonly maxBackoffMs?: number;
}

export interface AutomationAction {
  readonly objective: string;
  readonly constraints?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
}

export type AutomationRunTrigger = "manual" | "schedule" | "event" | "condition";
export type AutomationRunStatus =
  | "QUEUED"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "BLOCKED"
  | "CANCELLED"
  | "SKIPPED"
  | "AWAITING_RETRY"
  | "INTERRUPTED";

export interface AutomationDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: 1;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly trigger: TriggerSpec;
  readonly action: AutomationAction;
  readonly missedRunPolicy: MissedRunPolicy;
  readonly retryPolicy: RetryPolicy;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextRunAt: string | null;
  readonly lastScheduledAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastRunStatus: AutomationRunStatus | null;
}

export interface AutomationEventOrigin {
  readonly definitionId: string;
  readonly runId: string;
  readonly depth: number;
  readonly trail: readonly string[];
}

export interface AutomationRun {
  readonly id: string;
  readonly definitionId: string;
  readonly trigger: AutomationRunTrigger;
  readonly idempotencyKey: string;
  readonly scheduledFor: string | null;
  readonly actor: string;
  readonly status: AutomationRunStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly missionId: string | null;
  readonly error: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly nextRetryAt: string | null;
  readonly objectivePreview: string;
  readonly triggerOrigin?: AutomationEventOrigin;
}

export interface AutomationMissionRequest {
  readonly definitionId: string;
  readonly runId: string;
  readonly objective: string;
  readonly constraints?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly trigger: AutomationRunTrigger;
  readonly scheduledFor: string | null;
  readonly actor: string;
  readonly signal: AbortSignal;
  readonly attempt: number;
  readonly origin?: AutomationEventOrigin;
}

export interface AutomationLauncherResult {
  readonly missionId: string;
  readonly done?: Promise<{ readonly state: "COMPLETED" | "FAILED" | "BLOCKED" | "CANCELLED"; readonly error?: string }>;
}

export interface AutomationLauncher {
  launch(request: AutomationMissionRequest): Promise<AutomationLauncherResult>;
  cancel?(missionId: string): Promise<void> | void;
  conditionContext?(): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface SchedulerOptions {
  readonly dataDir: string;
  readonly launcher: AutomationLauncher;
  readonly now?: () => Date;
  readonly maxConcurrentRuns?: number;
  readonly maxHistoryEntries?: number;
  readonly maxCatchUpRuns?: number;
  readonly maxEventChainDepth?: number;
}

export interface SchedulerStoreFile {
  readonly version: 1;
  readonly definitions: readonly AutomationDefinition[];
  readonly runs: readonly AutomationRun[];
  readonly dedupeKeys?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export class AutomationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationValidationError";
  }
}

const MAX_RUN_HISTORY = 500;
const MAX_CATCH_UP_DEFAULT = 10;
const MAX_OBJECTIVE_CHARS = 8000;
const MAX_EVENT_CHAIN_DEPTH_DEFAULT = 4;
const MAX_DEDUPE_KEYS_PER_DEF = 2000;

function iso(date: Date): string { return date.toISOString(); }
function makeId(prefix: string): string { return `${prefix}_${Date.now().toString(36)}${randomBytes(5).toString("hex")}`; }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

function validateId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)) {
    throw new AutomationValidationError("id must be 1-64 chars: lowercase letters, digits, dot, underscore or dash");
  }
  return value;
}

function validateTimeZone(tz: unknown): string | undefined {
  if (tz === undefined) return undefined;
  if (typeof tz !== "string" || tz.trim().length === 0 || tz.length > 64) throw new AutomationValidationError("timeZone must be a valid IANA time zone");
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date()); } catch { throw new AutomationValidationError(`invalid timeZone: ${tz}`); }
  return tz;
}

export function validateTrigger(raw: unknown): TriggerSpec {
  if (!isRecord(raw) || typeof raw["type"] !== "string") throw new AutomationValidationError("trigger must be an object with a type");
  const type = raw["type"];
  if (type === "manual") return { type: "manual" };
  if (type === "interval") {
    const sec = raw["intervalSeconds"];
    if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 1 || sec > 31_536_000) throw new AutomationValidationError("intervalSeconds must be between 1 and 31536000");
    const startAt = raw["startAt"];
    if (startAt !== undefined && (typeof startAt !== "string" || Number.isNaN(Date.parse(startAt)))) throw new AutomationValidationError("startAt must be a valid ISO timestamp");
    return { type: "interval", intervalSeconds: Math.floor(sec), ...(typeof startAt === "string" ? { startAt: iso(new Date(startAt)) } : {}) };
  }
  if (type === "daily") {
    const time = raw["time"];
    if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new AutomationValidationError("daily trigger time must be HH:MM (24h)");
    const days = raw["daysOfWeek"];
    if (days !== undefined && (!Array.isArray(days) || days.some((d) => !Number.isInteger(d) || (d as number) < 0 || (d as number) > 6))) {
      throw new AutomationValidationError("daysOfWeek must be an array of integers 0-6 (0=Sunday)");
    }
    const timeZone = validateTimeZone(raw["timeZone"]);
    return { type: "daily", time, ...(days !== undefined ? { daysOfWeek: [...new Set(days as number[])].sort((a, b) => a - b) } : {}), ...(timeZone ? { timeZone } : {}) };
  }
  if (type === "event") {
    const eventType = raw["eventType"];
    if (typeof eventType !== "string" || eventType.trim().length === 0 || eventType.length > 128) throw new AutomationValidationError("eventType must be a non-empty string");
    const condition = raw["condition"] === undefined ? undefined : validateCondition(raw["condition"]);
    return { type: "event", eventType, ...(condition ? { condition } : {}) };
  }
  if (type === "condition") {
    const sec = raw["intervalSeconds"];
    if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 1 || sec > 31_536_000) throw new AutomationValidationError("intervalSeconds must be between 1 and 31536000");
    return { type: "condition", intervalSeconds: Math.floor(sec), condition: validateCondition(raw["condition"]) };
  }
  throw new AutomationValidationError(`unsupported trigger type: ${String(type)}`);
}

export function validateCondition(raw: unknown): ConditionSpec {
  if (!isRecord(raw)) throw new AutomationValidationError("condition must be an object");
  const path = raw["path"];
  if (typeof path !== "string" || path.trim().length === 0 || path.length > 256 || path.includes("..")) throw new AutomationValidationError("condition.path must be a bounded dotted path");
  const operator = raw["operator"];
  const allowed: readonly ConditionOperator[] = ["exists", "not-exists", "equals", "not-equals", "gt", "gte", "lt", "lte"];
  if (typeof operator !== "string" || !allowed.includes(operator as ConditionOperator)) throw new AutomationValidationError(`condition.operator must be one of ${allowed.join(", ")}`);
  return { path, operator: operator as ConditionOperator, ...(raw["value"] !== undefined ? { value: raw["value"] as JsonValue } : {}) };
}

function validateRetry(raw: unknown): RetryPolicy {
  if (raw === undefined) return { maxRetries: 0, backoffMs: 1000, backoffMultiplier: 1, maxBackoffMs: 60_000 };
  if (!isRecord(raw)) throw new AutomationValidationError("retryPolicy must be an object");
  const maxRetries = raw["maxRetries"] ?? 0;
  const backoffMs = raw["backoffMs"] ?? 1000;
  const mult = raw["backoffMultiplier"] ?? 1;
  const maxBackoffMs = raw["maxBackoffMs"] ?? 300_000;
  if (!Number.isInteger(maxRetries) || (maxRetries as number) < 0 || (maxRetries as number) > 10) throw new AutomationValidationError("retryPolicy.maxRetries must be 0-10");
  if (typeof backoffMs !== "number" || !Number.isFinite(backoffMs) || backoffMs < 0 || backoffMs > 3_600_000) throw new AutomationValidationError("retryPolicy.backoffMs must be 0-3600000");
  if (typeof mult !== "number" || !Number.isFinite(mult) || mult < 1 || mult > 10) throw new AutomationValidationError("retryPolicy.backoffMultiplier must be 1-10");
  if (typeof maxBackoffMs !== "number" || !Number.isFinite(maxBackoffMs) || maxBackoffMs < 0 || maxBackoffMs > 86_400_000) throw new AutomationValidationError("retryPolicy.maxBackoffMs must be 0-86400000");
  return { maxRetries: maxRetries as number, backoffMs: Math.floor(backoffMs), backoffMultiplier: mult, maxBackoffMs: Math.floor(maxBackoffMs) };
}

function valueAtPath(context: Record<string, unknown>, path: string): unknown {
  let cur: unknown = context;
  for (const segment of path.split(".")) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

export function evaluateCondition(condition: ConditionSpec, context: Record<string, unknown>): boolean {
  const actual = valueAtPath(context, condition.path);
  switch (condition.operator) {
    case "exists": return actual !== undefined && actual !== null;
    case "not-exists": return actual === undefined || actual === null;
    case "equals": return actual === condition.value;
    case "not-equals": return actual !== condition.value;
    case "gt": return typeof actual === "number" && typeof condition.value === "number" && actual > condition.value;
    case "gte": return typeof actual === "number" && typeof condition.value === "number" && actual >= condition.value;
    case "lt": return typeof actual === "number" && typeof condition.value === "number" && actual < condition.value;
    case "lte": return typeof actual === "number" && typeof condition.value === "number" && actual <= condition.value;
    default: return false;
  }
}

// --- Time-zone aware daily schedule calculation (no external dependency) ---

function zonedParts(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) map[part.type] = part.value;
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(map["year"]), month: Number(map["month"]), day: Number(map["day"]),
    hour: Number(map["hour"]) % 24, minute: Number(map["minute"]),
    weekday: weekdays[map["weekday"] ?? "Sun"] ?? 0,
  };
}

function offsetMsAt(utcMs: number, timeZone: string): number {
  const p = zonedParts(new Date(utcMs), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
  return asUtc - Math.floor(utcMs / 60_000) * 60_000;
}

/** Convert a wall-clock time in `timeZone` to a UTC instant. Handles DST
 *  gaps deterministically by shifting forward to the first valid local minute
 *  at or after the requested time on the same date (or next valid day when
 *  dropped off midnight is impossible). Ambiguous fall-back times resolve to
 *  the earlier instant (standard-first deterministic choice). */
function zonedWallTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date | null {
  const targetWall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Try offsets observed around the target (before and after) to cover DST transitions.
  const probe = Date.UTC(year, month - 1, day, 12, 0, 0, 0);
  const offsets = new Set<number>([
    offsetMsAt(probe - 86_400_000, timeZone),
    offsetMsAt(probe, timeZone),
    offsetMsAt(probe + 86_400_000, timeZone),
  ]);
  const candidates: number[] = [];
  for (const off of offsets) {
    const utc = targetWall - off;
    const p = zonedParts(new Date(utc), timeZone);
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) candidates.push(utc);
  }
  if (candidates.length > 0) return new Date(Math.min(...candidates));
  // Nonexistent wall time (spring-forward gap): shift forward in 1-minute
  // steps up to 180 minutes, returning the first instant whose local wall time
  // is at or after the requested time on the same local date.
  const requestedMinutes = hour * 60 + minute;
  for (let delta = 1; delta <= 180; delta++) {
    const shiftedWall = Date.UTC(year, month - 1, day, 0, requestedMinutes + delta, 0, 0);
    const sw = new Date(shiftedWall);
    for (const off of offsets) {
      const utc = shiftedWall - off;
      const p = zonedParts(new Date(utc), timeZone);
      if (p.year === sw.getUTCFullYear() && p.month === sw.getUTCMonth() + 1 && p.day === sw.getUTCDate() && p.hour * 60 + p.minute === requestedMinutes + delta) {
        return new Date(utc);
      }
    }
  }
  return null;
}

export function nextDailyRun(after: Date, trigger: Extract<TriggerSpec, { type: "daily" }>): Date {
  const timeZone = trigger.timeZone ?? "UTC";
  const [hourStr, minuteStr] = trigger.time.split(":");
  const hour = Number(hourStr), minute = Number(minuteStr);
  const startParts = zonedParts(after, timeZone);
  const startDayUtc = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
  for (let offset = 0; offset <= 14; offset++) {
    const d = new Date(startDayUtc + offset * 86_400_000);
    const year = d.getUTCFullYear(), month = d.getUTCMonth() + 1, day = d.getUTCDate();
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (trigger.daysOfWeek && trigger.daysOfWeek.length > 0 && !trigger.daysOfWeek.includes(weekday)) continue;
    const candidate = zonedWallTimeToUtc(year, month, day, hour, minute, timeZone);
    if (!candidate) continue;
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  // Bounded search failed (unexpected; e.g. time zone without any valid dates):
  // fail closed to a 24h retry rather than throwing in tick.
  return new Date(after.getTime() + 86_400_000);
}

function computeNextRun(definition: AutomationDefinition, from: Date): string | null {
  const trigger = definition.trigger;
  if (trigger.type === "manual" || trigger.type === "event") return null;
  if (trigger.type === "interval") {
    if (trigger.startAt) {
      const start = new Date(trigger.startAt);
      if (start.getTime() > from.getTime()) return iso(start);
    }
    return iso(new Date(from.getTime() + trigger.intervalSeconds * 1000));
  }
  if (trigger.type === "condition") {
    return iso(new Date(from.getTime() + trigger.intervalSeconds * 1000));
  }
  if (trigger.type === "daily") return iso(nextDailyRun(from, trigger));
  return null;
}

/** Advance a trigger from a due slot to the first future occurrence. */
function nextOccurrenceAfter(definition: AutomationDefinition, slotIso: string, now: Date, missed: boolean): string | null {
  const trigger = definition.trigger;
  if (trigger.type === "manual" || trigger.type === "event") return null;
  if (trigger.type === "interval") {
    if (missed) {
      const intervalMs = trigger.intervalSeconds * 1000;
      const elapsed = now.getTime() - new Date(slotIso).getTime();
      const steps = Math.floor(elapsed / intervalMs) + 1;
      return iso(new Date(new Date(slotIso).getTime() + steps * intervalMs));
    }
    return iso(new Date(new Date(slotIso).getTime() + trigger.intervalSeconds * 1000));
  }
  if (trigger.type === "condition") return iso(new Date(now.getTime() + trigger.intervalSeconds * 1000));
  if (trigger.type === "daily") return iso(nextDailyRun(now, trigger));
  return null;
}

export class AutomationScheduler {
  private readonly storeFile: string;
  private readonly now: () => Date;
  private readonly maxConcurrentRuns: number;
  private readonly maxHistoryEntries: number;
  private readonly maxCatchUpRuns: number;
  private readonly maxEventChainDepth: number;
  private definitions = new Map<string, AutomationDefinition>();
  private runs: AutomationRun[] = [];
  private idempotencyByDef = new Map<string, Map<string, string>>();
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private activeRuns = 0;
  private readonly activeByDefinition = new Map<string, number>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly runDone = new Map<string, Promise<void>>();
  private queue: string[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: SchedulerOptions) {
    this.storeFile = join(options.dataDir, "automation", "scheduler.json");
    this.now = options.now ?? (() => new Date());
    this.maxConcurrentRuns = Math.max(1, options.maxConcurrentRuns ?? 1);
    this.maxHistoryEntries = Math.max(10, options.maxHistoryEntries ?? MAX_RUN_HISTORY);
    this.maxCatchUpRuns = Math.max(1, options.maxCatchUpRuns ?? MAX_CATCH_UP_DEFAULT);
    this.maxEventChainDepth = Math.max(1, options.maxEventChainDepth ?? MAX_EVENT_CHAIN_DEPTH_DEFAULT);
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        if (existsSync(this.storeFile)) {
          let parsed: unknown;
          try { parsed = JSON.parse(readFileSync(this.storeFile, "utf8")); } catch { throw new AutomationValidationError("automation store is corrupt; refusing to load"); }
          if (!isRecord(parsed) || parsed["version"] !== 1 || !Array.isArray(parsed["definitions"]) || !Array.isArray(parsed["runs"])) {
            throw new AutomationValidationError("automation store has an unsupported shape/version; refusing to load");
          }
          this.definitions.clear();
          for (const entry of parsed["definitions"]) {
            if (isRecord(entry) && typeof entry["id"] === "string") {
              this.definitions.set(entry["id"], entry as unknown as AutomationDefinition);
            }
          }
          this.runs = (parsed["runs"] as AutomationRun[]).map(clone);
          this.idempotencyByDef.clear();
          const rawDedupe = parsed["dedupeKeys"];
          if (isRecord(rawDedupe)) {
            for (const [defId, keysObj] of Object.entries(rawDedupe)) {
              if (!isRecord(keysObj)) continue;
              const map = new Map<string, string>();
              for (const [k, runId] of Object.entries(keysObj)) {
                if (typeof runId === "string") map.set(k, runId);
              }
              this.idempotencyByDef.set(defId, map);
            }
          }
          for (const r of this.runs) {
            let map = this.idempotencyByDef.get(r.definitionId);
            if (!map) { map = new Map(); this.idempotencyByDef.set(r.definitionId, map); }
            if (!map.has(r.idempotencyKey)) map.set(r.idempotencyKey, r.id);
          }
        }
        const nowIso = iso(this.now());
        let changed = false;
        for (let i = 0; i < this.runs.length; i++) {
          const r = this.runs[i]!;
          if (r.status === "RUNNING" || r.status === "QUEUED") {
            this.runs[i] = { ...r, status: "INTERRUPTED", error: r.error ?? "process restarted while run was active; not automatically re-dispatched", completedAt: nowIso };
            changed = true;
          }
        }
        for (const [id, def] of this.definitions) {
          if (!def.enabled || def.paused) continue;
          if ((def.trigger.type === "interval" || def.trigger.type === "daily" || def.trigger.type === "condition") && def.nextRunAt === null) {
            const next = computeNextRun(def, this.now());
            this.definitions.set(id, { ...def, nextRunAt: next });
            changed = true;
          }
        }
        if (changed) await this.persist();
        this.loaded = true;
      } finally {
        this.loadPromise = null;
      }
    })();
    return this.loadPromise;
  }

  start(intervalMs: number = 1000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, Math.max(50, Math.min(intervalMs, 60_000)));
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    await this.tickChain.catch(() => undefined);
  }

  async listDefinitions(): Promise<AutomationDefinition[]> {
    await this.load();
    return [...this.definitions.values()].map(clone).sort((a, b) => a.id.localeCompare(b.id));
  }

  async getDefinition(id: string): Promise<AutomationDefinition | undefined> {
    await this.load();
    const def = this.definitions.get(id);
    return def ? clone(def) : undefined;
  }

  async getRun(id: string): Promise<AutomationRun | undefined> {
    await this.load();
    const run = this.runs.find((r) => r.id === id);
    return run ? clone(run) : undefined;
  }

  async listRuns(filter: { definitionId?: string; limit?: number } = {}): Promise<AutomationRun[]> {
    await this.load();
    const limit = Math.max(1, Math.min(filter.limit ?? 100, this.maxHistoryEntries));
    return this.runs
      .filter((r) => !filter.definitionId || r.definitionId === filter.definitionId)
      .slice(-limit).reverse().map(clone);
  }

  async createDefinition(input: unknown): Promise<AutomationDefinition> {
    await this.load();
    if (!isRecord(input)) throw new AutomationValidationError("definition must be an object");
    if ("permissions" in input) throw new AutomationValidationError("automation definitions cannot grant permissions");
    if ("shell" in input || "command" in input) throw new AutomationValidationError("automation definitions cannot contain arbitrary shell/command payloads; use a governed mission objective");
    const id = input["id"] === undefined ? makeId("auto") : validateId(input["id"]);
    if (this.definitions.has(id)) throw new AutomationValidationError(`automation definition '${id}' already exists`);
    const name = input["name"];
    if (typeof name !== "string" || name.trim().length === 0 || name.length > 200) throw new AutomationValidationError("name must be a non-empty string (max 200)");
    const description = input["description"] ?? "";
    if (typeof description !== "string" || description.length > 2000) throw new AutomationValidationError("description must be a string (max 2000)");
    const trigger = validateTrigger(input["trigger"]);
    const actionRaw = input["action"];
    if (!isRecord(actionRaw) || typeof actionRaw["objective"] !== "string" || actionRaw["objective"].trim().length === 0 || actionRaw["objective"].length > MAX_OBJECTIVE_CHARS) {
      throw new AutomationValidationError(`action.objective must be a non-empty string (max ${MAX_OBJECTIVE_CHARS})`);
    }
    if ("permissions" in actionRaw) throw new AutomationValidationError("action cannot grant permissions");
    const constraintsRaw = actionRaw["constraints"];
    if (constraintsRaw !== undefined && (!Array.isArray(constraintsRaw) || constraintsRaw.length > 32 || constraintsRaw.some((c) => typeof c !== "string" || c.length > 500))) {
      throw new AutomationValidationError("action.constraints must be an array of at most 32 short strings");
    }
    const criteriaRaw = actionRaw["acceptanceCriteria"];
    if (criteriaRaw !== undefined && (!Array.isArray(criteriaRaw) || criteriaRaw.length > 64 || criteriaRaw.some((c) => typeof c !== "string" || c.length > 2000))) {
      throw new AutomationValidationError("action.acceptanceCriteria must be an array of at most 64 strings");
    }
    const action: AutomationAction = {
      objective: actionRaw["objective"].trim(),
      ...(constraintsRaw !== undefined ? { constraints: constraintsRaw as string[] } : {}),
      ...(criteriaRaw !== undefined ? { acceptanceCriteria: criteriaRaw as string[] } : {}),
    };
    const missedRaw = input["missedRunPolicy"] ?? "run-once";
    if (missedRaw !== "skip" && missedRaw !== "run-once" && missedRaw !== "catch-up") throw new AutomationValidationError("missedRunPolicy must be skip, run-once or catch-up");
    const retryPolicy = validateRetry(input["retryPolicy"]);
    const now = this.now();
    const nowIso = iso(now);
    const enabled = input["enabled"] === undefined ? true : input["enabled"];
    if (typeof enabled !== "boolean") throw new AutomationValidationError("enabled must be boolean");
    const paused = input["paused"] === undefined ? false : input["paused"];
    if (typeof paused !== "boolean") throw new AutomationValidationError("paused must be boolean");
    const base: AutomationDefinition = {
      id, name: name.trim(), description, version: 1, enabled, paused, trigger, action,
      missedRunPolicy: missedRaw, retryPolicy,
      createdAt: nowIso, updatedAt: nowIso,
      nextRunAt: null, lastScheduledAt: null, lastRunAt: null, lastRunStatus: null,
    };
    const def: AutomationDefinition = { ...base, nextRunAt: enabled && !paused ? computeNextRun(base, now) : null };
    this.definitions.set(id, def);
    try {
      await this.persist();
    } catch (error) {
      this.definitions.delete(id);
      throw error;
    }
    return clone(def);
  }

  async updateDefinition(id: string, patch: unknown): Promise<AutomationDefinition> {
    await this.load();
    if (!isRecord(patch)) throw new AutomationValidationError("update must be an object");
    if ("permissions" in patch) throw new AutomationValidationError("automation definitions cannot grant permissions");
    const existing = this.definitions.get(id);
    if (!existing) throw new AutomationValidationError(`automation definition '${id}' was not found`);
    let next: AutomationDefinition = clone(existing);
    if (patch["name"] !== undefined) {
      if (typeof patch["name"] !== "string" || patch["name"].trim().length === 0 || patch["name"].length > 200) throw new AutomationValidationError("name must be a non-empty string (max 200)");
      next = { ...next, name: patch["name"].trim() };
    }
    if (patch["description"] !== undefined) {
      if (typeof patch["description"] !== "string" || patch["description"].length > 2000) throw new AutomationValidationError("description must be a string (max 2000)");
      next = { ...next, description: patch["description"] };
    }
    if (patch["trigger"] !== undefined) next = { ...next, trigger: validateTrigger(patch["trigger"]) };
    if (patch["action"] !== undefined) {
      const actionRaw = patch["action"];
      if (!isRecord(actionRaw) || typeof actionRaw["objective"] !== "string" || actionRaw["objective"].trim().length === 0 || actionRaw["objective"].length > MAX_OBJECTIVE_CHARS) throw new AutomationValidationError("action.objective must be a non-empty string");
      if ("permissions" in actionRaw) throw new AutomationValidationError("action cannot grant permissions");
      const constraintsRaw = actionRaw["constraints"];
      if (constraintsRaw !== undefined && (!Array.isArray(constraintsRaw) || constraintsRaw.some((c) => typeof c !== "string" || c.length > 500))) throw new AutomationValidationError("action.constraints must be an array of strings");
      const criteriaRaw = actionRaw["acceptanceCriteria"];
      if (criteriaRaw !== undefined && (!Array.isArray(criteriaRaw) || criteriaRaw.some((c) => typeof c !== "string" || c.length > 2000))) throw new AutomationValidationError("action.acceptanceCriteria must be an array of strings");
      next = { ...next, action: { objective: actionRaw["objective"].trim(), ...(constraintsRaw !== undefined ? { constraints: constraintsRaw as string[] } : {}), ...(criteriaRaw !== undefined ? { acceptanceCriteria: criteriaRaw as string[] } : {}) } };
    }
    if (patch["missedRunPolicy"] !== undefined) {
      if (patch["missedRunPolicy"] !== "skip" && patch["missedRunPolicy"] !== "run-once" && patch["missedRunPolicy"] !== "catch-up") throw new AutomationValidationError("missedRunPolicy must be skip, run-once or catch-up");
      next = { ...next, missedRunPolicy: patch["missedRunPolicy"] as MissedRunPolicy };
    }
    if (patch["retryPolicy"] !== undefined) next = { ...next, retryPolicy: validateRetry(patch["retryPolicy"]) };
    if (patch["enabled"] !== undefined) {
      if (typeof patch["enabled"] !== "boolean") throw new AutomationValidationError("enabled must be boolean");
      next = { ...next, enabled: patch["enabled"] };
    }
    if (patch["paused"] !== undefined) {
      if (typeof patch["paused"] !== "boolean") throw new AutomationValidationError("paused must be boolean");
      next = { ...next, paused: patch["paused"] };
    }
    const now = this.now();
    const activeScheduled = next.enabled && !next.paused;
    const triggerChanged = patch["trigger"] !== undefined;
    const resumed = (existing.paused && !next.paused) || (!existing.enabled && next.enabled);
    if (!activeScheduled) {
      next = { ...next, nextRunAt: null, updatedAt: iso(now) };
    } else if (triggerChanged || resumed || next.nextRunAt === null) {
      next = { ...next, nextRunAt: computeNextRun(next, now), lastScheduledAt: resumed ? iso(now) : next.lastScheduledAt, updatedAt: iso(now) };
    } else {
      next = { ...next, updatedAt: iso(now) };
    }
    this.definitions.set(id, next);
    try {
      await this.persist();
    } catch (error) {
      this.definitions.set(id, existing);
      throw error;
    }
    return clone(next);
  }

  async setEnabled(id: string, enabled: boolean): Promise<AutomationDefinition> { return this.updateDefinition(id, { enabled }); }
  async pause(id: string): Promise<AutomationDefinition> { return this.updateDefinition(id, { paused: true }); }
  async resume(id: string): Promise<AutomationDefinition> { return this.updateDefinition(id, { paused: false }); }

  async deleteDefinition(id: string): Promise<{ deleted: boolean }> {
    await this.load();
    const existing = this.definitions.get(id);
    if (!existing) return { deleted: false };
    this.definitions.delete(id);
    try {
      await this.persist();
    } catch (error) {
      this.definitions.set(id, existing);
      throw error;
    }
    return { deleted: true };
  }

  async runNow(id: string, options: { actor?: string; idempotencyKey?: string } = {}): Promise<{ run: AutomationRun; duplicate: boolean }> {
    await this.load();
    const def = this.definitions.get(id);
    if (!def) throw new AutomationValidationError(`automation definition '${id}' was not found`);
    if (!def.enabled) throw new AutomationValidationError(`automation definition '${id}' is disabled`);
    if (def.paused) throw new AutomationValidationError(`automation definition '${id}' is paused`);
    const key = options.idempotencyKey ?? makeId("manual");
    return this.enqueueRun(def, "manual", null, key, options.actor ?? "operator");
  }

  async triggerEvent(eventType: string, payload: Record<string, unknown> = {}, options: { eventId?: string; actor?: string; origin?: AutomationEventOrigin } = {}): Promise<AutomationRun[]> {
    await this.load();
    if (typeof eventType !== "string" || eventType.trim().length === 0 || eventType.length > 128) throw new AutomationValidationError("eventType is required");
    if (options.origin && options.origin.depth >= this.maxEventChainDepth) {
      return [];
    }
    const eventId = options.eventId ?? makeId("evt");
    const runs: AutomationRun[] = [];
    for (const def of [...this.definitions.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!def.enabled || def.paused) continue;
      if (def.trigger.type !== "event" || def.trigger.eventType !== eventType) continue;
      if (options.origin && (options.origin.definitionId === def.id || options.origin.trail.includes(def.id))) continue;
      if (def.trigger.condition && !evaluateCondition(def.trigger.condition, payload)) continue;
      const key = `event:${def.id}:${eventType}:${eventId}`;
      const nextOrigin: AutomationEventOrigin = options.origin
        ? { definitionId: def.id, runId: "", depth: options.origin.depth + 1, trail: [...options.origin.trail, def.id] }
        : { definitionId: def.id, runId: "", depth: 1, trail: [def.id] };
      const result = await this.enqueueRun(def, "event", null, key, options.actor ?? "event", false, nextOrigin);
      if (!result.duplicate) runs.push(result.run);
    }
    return runs;
  }

  /** Deterministic scheduler tick. Safe to call manually (tests) or by timer. */
  tick(now: Date = this.now()): Promise<void> {
    const next = this.tickChain.then(async () => {
      await this.load();
      const defsSnapshot = new Map([...this.definitions.entries()].map(([k, v]) => [k, clone(v)]));
      const runsSnapshot = this.runs.map(clone);
      const queueSnapshot = [...this.queue];
      let changed = false;
      try {
        for (const def of [...this.definitions.values()].sort((a, b) => a.id.localeCompare(b.id))) {
          if (!def.enabled || def.paused) continue;
          const trigger = def.trigger;
          if (trigger.type === "manual" || trigger.type === "event") continue;
          let nextRunAt = def.nextRunAt;
          if (nextRunAt === null) {
            nextRunAt = computeNextRun(def, now);
            this.definitions.set(def.id, { ...def, nextRunAt, updatedAt: iso(now) });
            changed = true;
            continue;
          }
          if (Date.parse(nextRunAt) > now.getTime()) continue;
          if (trigger.type === "condition") {
            let context: Record<string, unknown> = {};
            try { context = (await this.options.launcher.conditionContext?.()) ?? {}; } catch { context = {}; }
            if (!evaluateCondition(trigger.condition, context)) {
              const advanced = nextOccurrenceAfter(def, nextRunAt, now, false);
              this.definitions.set(def.id, { ...def, nextRunAt: advanced, lastScheduledAt: nextRunAt, updatedAt: iso(now) });
              changed = true;
              continue;
            }
          }
          const dueSlots = this.dueSlots(def, nextRunAt, now);
          const policy = def.missedRunPolicy;
          if (policy === "skip" && dueSlots.length > 1) {
            // do not execute missed slots; skip directly to next future slot
          } else {
            let slots = dueSlots;
            if (policy === "run-once") slots = [dueSlots[0]!];
            if (policy === "catch-up") slots = dueSlots.slice(0, this.maxCatchUpRuns);
            for (const slot of slots) {
              const key = `schedule:${def.id}:${slot}`;
              const r = await this.enqueueRun(def, slot === nextRunAt ? (trigger.type === "condition" ? "condition" : "schedule") : "schedule", slot, key, "scheduler", true);
              if (!r.duplicate) {
                this.definitions.set(def.id, { ...this.definitions.get(def.id)!, lastScheduledAt: slot });
                changed = true;
              }
            }
          }
          const updatedDef = this.definitions.get(def.id)!;
          const nextOcc = nextOccurrenceAfter(def, nextRunAt, now, dueSlots.length > 1);
          this.definitions.set(def.id, { ...updatedDef, nextRunAt: nextOcc, lastScheduledAt: dueSlots[dueSlots.length - 1] ?? nextRunAt, updatedAt: iso(now) });
          changed = true;
        }
        for (let i = 0; i < this.runs.length; i++) {
          const run = this.runs[i]!;
          if (run.status !== "AWAITING_RETRY" || !run.nextRetryAt) continue;
          if (Date.parse(run.nextRetryAt) > now.getTime()) continue;
          const def = this.definitions.get(run.definitionId);
          if (!def || !def.enabled || def.paused) continue;
          this.runs[i] = { ...run, status: "QUEUED", nextRetryAt: null };
          this.queue.push(run.id);
          changed = true;
        }
        if (changed) await this.persist();
      } catch (error) {
        this.definitions = defsSnapshot;
        this.runs = runsSnapshot;
        this.queue = queueSnapshot;
        throw error;
      }
      await this.pumpQueue();
    });
    this.tickChain = next.catch(() => undefined);
    return next;
  }

  private dueSlots(def: AutomationDefinition, nextRunAt: string, now: Date): string[] {
    const slots: string[] = [nextRunAt];
    if (def.trigger.type === "interval" || def.trigger.type === "condition") {
      const intervalMs = def.trigger.intervalSeconds * 1000;
      let cursor = Date.parse(nextRunAt) + intervalMs;
      const cap = def.missedRunPolicy === "catch-up" ? this.maxCatchUpRuns : 2;
      while (cursor <= now.getTime() && slots.length < cap) {
        slots.push(iso(new Date(cursor)));
        cursor += intervalMs;
      }
      return slots;
    }
    if (def.trigger.type === "daily" && def.missedRunPolicy !== "skip") {
      let cursor = nextDailyRun(new Date(nextRunAt), def.trigger);
      const cap = def.missedRunPolicy === "catch-up" ? this.maxCatchUpRuns : 1;
      while (cursor.getTime() <= now.getTime() && slots.length < cap) {
        slots.push(iso(cursor));
        cursor = nextDailyRun(cursor, def.trigger);
      }
    }
    return slots;
  }

  private trimRunHistory(): void {
    if (this.runs.length <= this.maxHistoryEntries) return;
    const isActive = (r: AutomationRun) => r.status === "QUEUED" || r.status === "RUNNING" || r.status === "AWAITING_RETRY";
    const activeCount = this.runs.filter(isActive).length;
    let toRemove = this.runs.length - Math.max(this.maxHistoryEntries, activeCount);
    if (toRemove <= 0) return;
    const kept: AutomationRun[] = [];
    for (const r of this.runs) {
      if (toRemove > 0 && !isActive(r)) {
        toRemove--;
        continue;
      }
      kept.push(r);
    }
    this.runs = kept;
  }

  private async enqueueRun(def: AutomationDefinition, trigger: AutomationRunTrigger, scheduledFor: string | null, idempotencyKey: string, actor: string, fromScheduler: boolean = false, triggerOrigin?: AutomationEventOrigin): Promise<{ run: AutomationRun; duplicate: boolean }> {
    const defDedupe = this.idempotencyByDef.get(def.id);
    const recordedRunId = defDedupe?.get(idempotencyKey);
    const existing = this.runs.find((r) => r.definitionId === def.id && r.idempotencyKey === idempotencyKey)
      ?? (recordedRunId ? this.runs.find((r) => r.id === recordedRunId) : undefined);
    if (existing) return { run: clone(existing), duplicate: true };
    if (recordedRunId) {
      const nowIso = iso(this.now());
      return {
        run: {
          id: recordedRunId,
          definitionId: def.id,
          trigger,
          idempotencyKey,
          scheduledFor,
          actor,
          status: "COMPLETED",
          attempt: 1,
          maxAttempts: 1 + def.retryPolicy.maxRetries,
          missionId: null,
          error: null,
          createdAt: nowIso,
          startedAt: null,
          completedAt: nowIso,
          nextRetryAt: null,
          objectivePreview: def.action.objective.slice(0, 160),
        },
        duplicate: true,
      };
    }
    const now = this.now();
    const maxAttempts = 1 + def.retryPolicy.maxRetries;
    const runId = makeId("run");
    const resolvedOrigin = triggerOrigin ? { ...triggerOrigin, runId } : undefined;
    const run: AutomationRun = {
      id: runId,
      definitionId: def.id,
      trigger,
      idempotencyKey,
      scheduledFor,
      actor,
      status: "QUEUED",
      attempt: 1,
      maxAttempts,
      missionId: null,
      error: null,
      createdAt: iso(now),
      startedAt: null,
      completedAt: null,
      nextRetryAt: null,
      objectivePreview: def.action.objective.slice(0, 160),
      ...(resolvedOrigin ? { triggerOrigin: resolvedOrigin } : {}),
    };
    const prevRuns = this.runs.map(clone);
    const prevQueue = [...this.queue];
    const prevDedupe = defDedupe ? new Map(defDedupe) : undefined;
    this.runs.push(run);
    this.trimRunHistory();
    this.queue.push(run.id);
    const nextDedupe = defDedupe ?? new Map<string, string>();
    nextDedupe.set(idempotencyKey, run.id);
    while (nextDedupe.size > MAX_DEDUPE_KEYS_PER_DEF) {
      const oldestKey = nextDedupe.keys().next().value;
      if (oldestKey === undefined) break;
      nextDedupe.delete(oldestKey);
    }
    this.idempotencyByDef.set(def.id, nextDedupe);
    try {
      await this.persist();
    } catch (error) {
      this.runs = prevRuns;
      this.queue = prevQueue;
      if (prevDedupe) this.idempotencyByDef.set(def.id, prevDedupe);
      else this.idempotencyByDef.delete(def.id);
      throw error;
    }
    if (!fromScheduler) await this.pumpQueue();
    return { run: clone(this.runs.find((r) => r.id === run.id) ?? run), duplicate: false };
  }

  private async pumpQueue(): Promise<void> {
    while (this.queue.length > 0 && this.activeRuns < this.maxConcurrentRuns) {
      const runId = this.queue.shift()!;
      const run = this.runs.find((r) => r.id === runId);
      if (!run) continue;
      if (run.status !== "QUEUED") continue;
      const def = this.definitions.get(run.definitionId);
      if (!def) continue;
      if (!def.enabled || def.paused) {
        const prev = clone(run);
        this.replaceRun(runId, { ...run, status: "SKIPPED", error: "definition disabled or paused before execution", completedAt: iso(this.now()) });
        try {
          await this.persist();
        } catch (error) {
          this.replaceRun(runId, prev);
          this.queue.unshift(runId);
          throw error;
        }
        continue;
      }
      const perDef = this.activeByDefinition.get(run.definitionId) ?? 0;
      if (perDef >= 1) {
        this.queue.unshift(runId);
        break;
      }
      await this.startRun(run, def);
    }
  }

  private async startRun(run: AutomationRun, def: AutomationDefinition): Promise<void> {
    const startedAt = iso(this.now());
    const prevRun = clone(run);
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    this.activeRuns++;
    this.activeByDefinition.set(def.id, (this.activeByDefinition.get(def.id) ?? 0) + 1);
    this.replaceRun(run.id, { ...run, status: "RUNNING", startedAt: run.startedAt ?? startedAt, attempt: run.attempt });
    try {
      await this.persist();
    } catch (error) {
      this.controllers.delete(run.id);
      this.activeRuns = Math.max(0, this.activeRuns - 1);
      const per = Math.max(0, (this.activeByDefinition.get(def.id) ?? 1) - 1);
      if (per === 0) this.activeByDefinition.delete(def.id); else this.activeByDefinition.set(def.id, per);
      this.replaceRun(run.id, prevRun);
      this.queue.unshift(run.id);
      throw error;
    }
    const donePromise = (async () => {
      try {
        const origin = run.triggerOrigin ?? { definitionId: def.id, runId: run.id, depth: 1, trail: [def.id] };
        const result = await this.options.launcher.launch({
          definitionId: def.id,
          runId: run.id,
          objective: def.action.objective,
          ...(def.action.constraints ? { constraints: def.action.constraints } : {}),
          ...(def.action.acceptanceCriteria ? { acceptanceCriteria: def.action.acceptanceCriteria } : {}),
          trigger: run.trigger,
          scheduledFor: run.scheduledFor,
          actor: run.actor,
          signal: controller.signal,
          attempt: run.attempt,
          origin,
        });
        if (controller.signal.aborted) {
          this.finalizeRun(run.id, { status: "CANCELLED", missionId: result.missionId, error: "cancelled by operator" });
          return;
        }
        const cur = this.runs.find((r) => r.id === run.id);
        if (cur) this.replaceRun(run.id, { ...cur, missionId: result.missionId });
        await this.persist().catch(() => undefined);
        if (result.done) {
          const aborted = new Promise<{ state: "CANCELLED"; error: string }>((resolve) => {
            if (controller.signal.aborted) resolve({ state: "CANCELLED", error: "cancelled by operator" });
            else controller.signal.addEventListener("abort", () => resolve({ state: "CANCELLED", error: "cancelled by operator" }), { once: true });
          });
          const outcome = await Promise.race([result.done, aborted]);
          if (controller.signal.aborted || this.runs.find((r) => r.id === run.id)?.status === "CANCELLED") {
            this.finalizeRun(run.id, { status: "CANCELLED", missionId: result.missionId, error: "cancelled by operator" });
          } else if (outcome.state === "COMPLETED") {
            this.finalizeRun(run.id, { status: "COMPLETED", missionId: result.missionId, error: null });
          } else if (outcome.state === "BLOCKED") {
            this.finalizeRun(run.id, { status: "BLOCKED", missionId: result.missionId, error: outcome.error ?? "mission blocked (approval/authority); automation does not bypass approval" });
          } else if (outcome.state === "CANCELLED") {
            this.finalizeRun(run.id, { status: "CANCELLED", missionId: result.missionId, error: outcome.error ?? "mission cancelled" });
          } else {
            await this.handleFailure(run.id, def, outcome.error ?? "mission failed");
          }
        } else {
          this.finalizeRun(run.id, { status: "COMPLETED", missionId: result.missionId, error: null });
        }
      } catch (error) {
        if (controller.signal.aborted) {
          this.finalizeRun(run.id, { status: "CANCELLED", error: "cancelled by operator" });
        } else {
          await this.handleFailure(run.id, def, error instanceof Error ? error.message : String(error)).catch(() => {
            this.finalizeRun(run.id, { status: "FAILED", error: error instanceof Error ? error.message : String(error) });
          });
        }
      } finally {
        this.controllers.delete(run.id);
        this.activeRuns = Math.max(0, this.activeRuns - 1);
        const per = Math.max(0, (this.activeByDefinition.get(def.id) ?? 1) - 1);
        if (per === 0) this.activeByDefinition.delete(def.id); else this.activeByDefinition.set(def.id, per);
        await this.persist().catch(() => undefined);
        await this.pumpQueue().catch(() => undefined);
      }
    })();
    this.runDone.set(run.id, donePromise);
    donePromise.finally(() => { this.runDone.delete(run.id); });
  }

  private async handleFailure(runId: string, def: AutomationDefinition, error: string): Promise<void> {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) return;
    if (run.attempt < run.maxAttempts) {
      const retry = def.retryPolicy;
      const exponent = Math.max(0, run.attempt - 1);
      const multiplier = Math.pow(retry.backoffMultiplier ?? 1, exponent);
      const delay = Math.min(retry.maxBackoffMs ?? 300_000, Math.floor(retry.backoffMs * multiplier));
      const nextRetryAt = iso(new Date(this.now().getTime() + delay));
      const existing = this.runs.find((r) => r.id === runId)!;
      const updated: AutomationRun = {
        ...existing,
        status: "AWAITING_RETRY",
        attempt: run.attempt + 1,
        error,
        nextRetryAt,
        completedAt: null,
        startedAt: null,
      };
      this.replaceRun(runId, updated);
      await this.persist();
      return;
    }
    this.finalizeRun(runId, { status: "FAILED", error });
  }

  private finalizeRun(runId: string, patch: Partial<AutomationRun>): void {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) return;
    const updated: AutomationRun = { ...run, ...patch, completedAt: iso(this.now()) };
    this.replaceRun(runId, updated);
    const def = this.definitions.get(updated.definitionId);
    if (def) {
      this.definitions.set(def.id, { ...def, lastRunAt: updated.completedAt, lastRunStatus: updated.status, updatedAt: iso(this.now()) });
    }
  }

  private replaceRun(runId: string, updated: AutomationRun): void {
    const idx = this.runs.findIndex((r) => r.id === runId);
    if (idx !== -1) this.runs[idx] = updated;
  }

  async cancelRun(runId: string): Promise<AutomationRun | undefined> {
    await this.load();
    const run = this.runs.find((r) => r.id === runId);
    if (!run) return undefined;
    if (["COMPLETED", "FAILED", "BLOCKED", "CANCELLED", "SKIPPED", "INTERRUPTED"].includes(run.status)) return clone(run);
    if (run.status === "AWAITING_RETRY") {
      const cancelled: AutomationRun = { ...run, status: "CANCELLED", error: "cancelled by operator", completedAt: iso(this.now()) };
      this.replaceRun(runId, cancelled);
      await this.persist();
      return clone(cancelled);
    }
    if (run.status === "QUEUED") {
      this.queue = this.queue.filter((id) => id !== runId);
      const cancelled: AutomationRun = { ...run, status: "CANCELLED", error: "cancelled by operator", completedAt: iso(this.now()) };
      this.replaceRun(runId, cancelled);
      await this.persist();
      return clone(cancelled);
    }
    // RUNNING
    const controller = this.controllers.get(runId);
    controller?.abort(new Error("cancelled by operator"));
    this.replaceRun(runId, { ...run, status: "CANCELLED", error: "cancelled by operator", completedAt: iso(this.now()) });
    if (run.missionId && this.options.launcher.cancel) {
      try { await this.options.launcher.cancel(run.missionId); } catch { /* already terminal */ }
    }
    await this.persist();
    return clone(this.runs.find((r) => r.id === runId)!);
  }

  /** Wait for all currently active/queued runs to settle (used by tests and shutdown). */
  async drain(): Promise<void> {
    for (;;) {
      const pending = [...this.runDone.values()];
      if (pending.length === 0) {
        await this.pumpQueue();
        if (this.runDone.size === 0 && this.queue.length === 0) return;
        continue;
      }
      await Promise.allSettled(pending);
      await new Promise((r) => setTimeout(r, 0));
      if (this.queue.length > 0) await this.pumpQueue();
      if (this.runDone.size === 0 && this.queue.length === 0) return;
    }
  }

  private async persist(): Promise<void> {
    const dedupeKeys: Record<string, Record<string, string>> = {};
    for (const [defId, map] of this.idempotencyByDef) {
      dedupeKeys[defId] = Object.fromEntries(map);
    }
    const payload: SchedulerStoreFile = { version: 1, definitions: [...this.definitions.values()], runs: this.runs, dedupeKeys };
    mkdirSync(dirname(this.storeFile), { recursive: true });
    const temp = `${this.storeFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(payload, null, 2), "utf8");
      renameSync(temp, this.storeFile);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* ignore */ }
      throw error;
    }
  }
}

export const __testing = { computeNextRun, nextOccurrenceAfter, nextDailyRun, zonedWallTimeToUtc, zonedParts };
