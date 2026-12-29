import { matchesAuthorization } from "./authorization-header.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync, readFileSync } from "node:fs";
import { resolve, relative, join } from "node:path";
import { executeProcess } from "../platform/process.js";
import { createId, type JsonObject } from "../core/types.js";
import { type QuackEvent } from "../events/event-bus.js";
import { createQuackSystem, type QuackSystem } from "../distributions/swe-system.js";
import { type MissionStatus, type MissionSubmission } from "../api/index.js";
import { type QuackConfig } from "../distributions/swe-config.js";
import { buildDashboardState } from "../dashboard/web/index.js";
import { studioHtml, studioScript, studioStyles } from "../dashboard/web/studio.js";
import { type AppRecipeCategory } from "../recipes/types.js";
import { redactSecrets } from "../security/secret-provider.js";
import { QueuedApprovalCallback } from "../security/approval-queue.js";
import { AutomationScheduler, AutomationValidationError, type AutomationEventOrigin, type AutomationLauncher } from "../automation/scheduler.js";
import { CompanyBrainService, CompanyBrainValidationError, type Principal, runCompanyBrainEvaluation } from "../company-brain/index.js";
import { assertNoReparsePoints, readFileContained, resolveContainedPath } from "../tools/workspace-paths.js";
import type { HarnessProviderEntry } from "../harness/contract.js";
import { writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";

export interface ApiServerConfig {
  readonly host?: string;
  readonly port?: number;
  readonly requestBodyLimitBytes?: number;
  readonly responseBodyLimitBytes?: number;
  readonly authentication?: boolean;
  readonly authToken?: string;
  readonly allowedOrigins?: readonly string[];
  readonly rateLimitPerMinute?: number;
  readonly allowNetworkExposure?: boolean;
  readonly system?: QuackSystem;
  readonly systemConfig?: Partial<QuackConfig>;
  /** Server-side token-to-principal mapping for HTTP Company Brain ACLs (D2). */
  readonly companyBrainPrincipals?: Readonly<Record<string, Principal>>;
  /** Authenticated single-operator principal (no silent '*' wildcard). */
  readonly defaultOperatorPrincipal?: Principal;
}

export interface ApiErrorResponse {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly status: number;
  };
}

export interface ApiMissionRecord {
  readonly id: string;
  readonly state: "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED";
  readonly goal: string;
  readonly actor: string;
  readonly missionId?: string;
  /** Durable runtime task id when known — the resume/cancel handle. */
  readonly taskId?: string;
  readonly loopId?: string;
  readonly traceId?: string;
  readonly iterations: number;
  readonly error?: string;
  readonly mode?: string;
  readonly providerId?: string;
  readonly model?: string;
  readonly safetyMode?: string;
  readonly dryRun?: boolean;
  readonly constraints?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly stopReason?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class QuackHttpServer {
  readonly system: QuackSystem;
  private readonly host: string;
  private readonly port: number;
  private readonly requestBodyLimitBytes: number;
  private readonly responseBodyLimitBytes: number;
  private readonly authentication: boolean;
  private readonly authToken: string;
  private readonly companyBrainPrincipals: ReadonlyMap<string, Principal>;
  private readonly defaultOperatorPrincipal: Principal;
  private readonly requestPrincipals = new WeakMap<IncomingMessage, Principal>();
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly rateLimitPerMinute: number;
  private readonly rateWindows = new Map<string, { startedAt: number; count: number }>();
  private readonly server: Server;
  private readonly missions = new Map<string, ApiMissionRecord>();
  private readonly missionControllers = new Map<string, AbortController>();
  private readonly streamClients = new Set<ServerResponse>();
  private readonly events: QuackEvent[] = [];
  private readonly detachEventLog: () => void;
  private readonly automationOriginStore = new AsyncLocalStorage<AutomationEventOrigin>();
  private readonly missionOrigins = new Map<string, AutomationEventOrigin>();
  readonly automation: AutomationScheduler;
  readonly companyBrain: CompanyBrainService;

  constructor(config: ApiServerConfig = {}) {
    if (!isLoopbackHost(config.host ?? "127.0.0.1")) throw new Error("QUACK API refuses non-loopback binding: remote authentication is not implemented.");
    const approver = config.systemConfig?.approver ?? new QueuedApprovalCallback();
    this.system = config.system ?? createQuackSystem({ ...config.systemConfig, approver });
    if (!config.system) this.system.companyRuntime.reconcileInterrupted();
    this.host = config.host ?? "127.0.0.1";
    this.port = config.port ?? 0;
    this.requestBodyLimitBytes = config.requestBodyLimitBytes ?? 1024 * 1024;
    this.responseBodyLimitBytes = config.responseBodyLimitBytes ?? 5 * 1024 * 1024;
    this.authentication = config.authentication ?? true;
    if (config.authToken === "") throw new Error("The API token must be nonempty.");
    this.authToken = config.authToken ?? randomBytes(32).toString("base64url");
    const principalsMap = new Map<string, Principal>();
    if (config.companyBrainPrincipals) {
      for (const [tok, p] of Object.entries(config.companyBrainPrincipals)) {
        if (!tok || !p?.id || p.id.toLowerCase() === "anonymous") {
          throw new Error("Configured Company Brain principals must have non-empty token and id.");
        }
        principalsMap.set(tok, { id: p.id, scopes: [...p.scopes], ...(p.isAdmin ? { isAdmin: true } : {}) });
      }
    }
    this.companyBrainPrincipals = principalsMap;
    this.defaultOperatorPrincipal = config.defaultOperatorPrincipal ?? { id: "quack-operator", scopes: ["default"] };
    this.allowedOrigins = new Set(config.allowedOrigins ?? []);
    this.rateLimitPerMinute = config.rateLimitPerMinute ?? 240;
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        if (error instanceof HttpError) {
          this.writeError(response, error.status, error.code, error.message);
          return;
        }
        this.writeError(response, 500, "server.internal_error", error instanceof Error ? error.message : String(error));
      });
    });
    this.detachEventLog = this.system.events.onAny((event) => {
      this.events.push(event);
      if (this.events.length > 500) this.events.splice(0, this.events.length - 500);
      // Event-triggered automation definitions are evaluated from canonical
      // runtime events; origin metadata prevents self-amplification and cycles.
      const payloadObj = (event.payload ?? {}) as Record<string, unknown>;
      const rawMissionId = typeof event.missionId === "string"
        ? event.missionId
        : (typeof payloadObj["missionId"] === "string" ? payloadObj["missionId"] : undefined);
      const origin = this.automationOriginStore.getStore() ?? (rawMissionId ? this.missionOrigins.get(rawMissionId) : undefined);
      void this.automation.triggerEvent(event.type, payloadObj, {
        eventId: event.id, actor: event.actor ?? "event", ...(origin ? { origin } : {}),
      }).catch(() => undefined);
    });
    const launcher: AutomationLauncher = {
      launch: (request) => this.launchAutomationMission(request),
      cancel: async (missionId) => {
        const controller = this.missionControllers.get(missionId);
        if (controller) controller.abort(new Error("Automation run cancelled by operator"));
      },
      conditionContext: () => this.automationConditionContext(),
    };
    this.automation = new AutomationScheduler({
      dataDir: this.system.config.dataDir,
      launcher,
      maxConcurrentRuns: 1,
    });
    this.companyBrain = new CompanyBrainService({ dataDir: this.system.config.dataDir });
    this.companyBrain.load();
  }

  /** Automations create ordinary governed missions through the existing
   *  GovernedMissionLoop (broker, approval queue, isolation, verification).
   *  They cannot grant permissions and cannot bypass approval. */
  private launchAutomationMission(request: import("../automation/scheduler.js").AutomationMissionRequest): Promise<import("../automation/scheduler.js").AutomationLauncherResult> {
    const id = `gov_${createId("mission")}`;
    const nowIso = new Date().toISOString();
    const criteriaText = request.acceptanceCriteria && request.acceptanceCriteria.length > 0
      ? `${request.objective}\n\nAcceptance criteria:\n${request.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
      : request.objective;
    const record: ApiMissionRecord = {
      id, state: "RUNNING", goal: request.objective, actor: request.actor, missionId: id,
      iterations: 0, mode: "governed", safetyMode: "supervised", dryRun: false,
      createdAt: nowIso, updatedAt: nowIso,
    };
    this.missions.set(id, record);
    const controller = new AbortController();
    this.missionControllers.set(id, controller);
    const origin: AutomationEventOrigin = request.origin ?? {
      definitionId: request.definitionId,
      runId: request.runId,
      depth: 1,
      trail: [request.definitionId],
    };
    this.missionOrigins.set(id, origin);
    this.missionOrigins.set(`governed:${id}`, origin);
    const onAbort = () => controller.abort(new Error("Automation run cancelled by operator"));
    request.signal.addEventListener("abort", onAbort, { once: true });
    const done = (async (): Promise<{ state: "COMPLETED" | "FAILED" | "BLOCKED" | "CANCELLED"; error?: string }> => {
      try {
        const result = await this.automationOriginStore.run(origin, () => this.system.governedMissionLoop.run({
          missionId: id,
          objective: criteriaText,
          ...(request.constraints && request.constraints.length > 0 ? { constraints: request.constraints } : {}),
          signal: controller.signal,
        }));
        if (result.ok) {
          const { run, finalState } = result.data;
          const cancelled = controller.signal.aborted;
          const state: "COMPLETED" | "FAILED" | "BLOCKED" | "CANCELLED" = cancelled
            ? "CANCELLED"
            : finalState === "SUCCEEDED" ? "COMPLETED" : finalState === "BLOCKED" ? "BLOCKED" : "FAILED";
          this.updateMission(id, {
            state: state === "COMPLETED" ? "COMPLETED" : "FAILED",
            iterations: run.iterations.length,
            stopReason: run.stopReason ?? null,
            ...(state === "BLOCKED" ? { error: "Mission blocked pending authority/approval — automation never auto-approves." } : {}),
          });
          return { state, ...(state === "BLOCKED" ? { error: "Mission blocked pending authority/approval" } : {}) };
        }
        this.updateMission(id, { state: "FAILED", error: result.error.message });
        return { state: "FAILED", error: result.error.message };
      } catch (err) {
        const cancelled = controller.signal.aborted;
        const message = cancelled ? "cancelled by operator" : (err instanceof Error ? err.message : String(err));
        this.updateMission(id, { state: "FAILED", error: cancelled ? message : (err instanceof Error ? err.message : String(err)) });
        return { state: cancelled ? "CANCELLED" : "FAILED", error: message };
      } finally {
        request.signal.removeEventListener("abort", onAbort);
        this.missionControllers.delete(id);
        this.missionOrigins.delete(id);
        this.missionOrigins.delete(`governed:${id}`);
      }
    })();
    return Promise.resolve({ missionId: id, done });
  }

  private automationConditionContext(): Record<string, unknown> {
    const active = [...this.missions.values()].filter((m) => m.state === "RUNNING" || m.state === "QUEUED").length;
    const pending = this.system.approvals?.list().filter((a) => a.state === "PENDING").length ?? 0;
    return {
      providers: { ids: this.system.providers.list(), count: this.system.providers.list().length },
      missions: { active },
      approvals: { pending },
    };
  }

  async start(): Promise<number> {
    if (this.server.listening) return this.address().port;
    await this.automation.load();
    this.automation.start(1000);
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve(this.address().port);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, this.host);
    });
  }

  async stop(): Promise<void> {
    for (const client of this.streamClients) {
      client.end();
    }
    this.streamClients.clear();
    this.detachEventLog();
    await this.automation.stop();
    await Promise.allSettled(this.system.mcpServers.list().map((server) => server.close()));
    await this.system.browser.close();
    if (!this.server.listening) return;
    const closing = new Promise<void>((resolve, reject) => {
      this.server.close((error) => error ? reject(error) : resolve());
    });
    this.server.closeAllConnections();
    await closing;
  }

  address(): { readonly host: string; readonly port: number; readonly url: string } {
    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : this.port;
    return { host: this.host, port, url: `http://${this.host}:${port}` };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.applySecureHeaders(response);
    this.enforceRateLimit(request);
    this.validateHost(request);
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    const method = request.method ?? "GET";
    const path = trimTrailingSlash(url.pathname);
    this.validateOrigin(request);
    if (method === "OPTIONS") {
      response.writeHead(204, { "Allow": "GET, POST, PATCH, OPTIONS" });
      response.end();
      return;
    }
    if (method === "GET" && path === "/dashboard" && this.authentication) {
      response.setHeader("WWW-Authenticate", 'Basic realm="QUACK"');
      const matchedToken = this.requireAuthentication(request, method);
      this.issueDashboardSession(response, matchedToken);
    }
    if (!isPublicRoute(method, path)) this.requireAuthentication(request, method);

    if (method === "GET" && path === "/health") {
      this.writeJson(response, 200, this.health());
      return;
    }

    if (method === "POST" && path === "/missions") {
      await this.createMission(request, response);
      return;
    }
    if (method === "POST" && path.startsWith("/missions/") && path.endsWith("/cancel")) {
      await this.cancelMission(path, request, response);
      return;
    }
    if (method === "POST" && path.startsWith("/missions/") && path.endsWith("/resume")) {
      await this.resumeMission(path, request, response);
      return;
    }
    if (method === "GET" && path === "/approvals/history") {
      this.getApprovalHistory(response);
      return;
    }
    if (method === "GET" && path === "/approvals") {
      this.listApprovals(response);
      return;
    }
    if (method === "POST" && path.startsWith("/approvals/") && (path.endsWith("/approve") || path.endsWith("/deny"))) {
      await this.decideApproval(path, request, response);
      return;
    }
    if (method === "GET" && path === "/missions") {
      this.writeJson(response, 200, { missions: this.listMissionRecords() });
      return;
    }
    if (method === "GET" && path.startsWith("/missions/") && path.endsWith("/status")) {
      this.getMissionStatus(path, response);
      return;
    }
    if (method === "GET" && path.startsWith("/missions/") && path.endsWith("/events")) {
      this.getMissionEvents(path, response);
      return;
    }
    if (method === "GET" && path.startsWith("/missions/")) {
      await this.getMission(path, response);
      return;
    }
    if (method === "GET" && path.startsWith("/traces/")) {
      await this.getTrace(path, response);
      return;
    }
    if (method === "GET" && path === "/traces") {
      await this.listTracesByMission(url.searchParams.get("missionId"), response);
      return;
    }
    if (method === "GET" && path === "/audit") {
      await this.getAuditTrail(url.searchParams.get("limit"), response);
      return;
    }
    if (method === "POST" && path === "/skills/import") {
      await this.importSkill(request, response);
      return;
    }
    if (method === "POST" && path.startsWith("/skills/") && path.endsWith("/enable")) {
      this.enableSkill(path, request, response);
      return;
    }
    if (method === "POST" && path.startsWith("/skills/") && path.endsWith("/disable")) {
      this.disableSkill(path, request, response);
      return;
    }
    if (method === "GET" && path === "/skills/history") {
      this.getSkillHistory(response);
      return;
    }
    if (method === "GET" && path === "/skills") {
      this.listSkills(response);
      return;
    }
    if (method === "POST" && path.startsWith("/skills/") && path.endsWith("/execute")) {
      await this.executeSkill(path, request, response);
      return;
    }
    if (method === "GET" && path === "/harnesses") {
      this.listHarnesses(response);
      return;
    }
    if (method === "GET" && path === "/improvement/proposals") {
      await this.listImprovementProposals(response);
      return;
    }
    if (method === "POST" && path.startsWith("/improvement/proposals/") && path.endsWith("/approve")) {
      await this.decideImprovementProposal(path, "APPROVE", request, response);
      return;
    }
    if (method === "POST" && path.startsWith("/improvement/proposals/") && path.endsWith("/reject")) {
      await this.decideImprovementProposal(path, "REJECT", request, response);
      return;
    }
    if (method === "GET" && path.startsWith("/improvement/proposals/")) {
      await this.getImprovementProposal(path, response);
      return;
    }
    if (method === "GET" && path === "/recipes") {
      this.listRecipes(url.searchParams.get("query") ?? "", url.searchParams.get("category") ?? undefined, response);
      return;
    }
    if (method === "POST" && path.startsWith("/recipes/") && path.endsWith("/plan")) {
      await this.planRecipe(path, request, response);
      return;
    }
    if (method === "GET" && path.startsWith("/recipes/")) {
      this.getRecipe(path, response);
      return;
    }
    if (method === "GET" && path === "/providers") {
      await this.listProviders(response);
      return;
    }
    if (method === "POST" && path === "/providers/test") {
      await this.testProvider(request, response);
      return;
    }
    if (method === "POST" && path === "/models/stream") {
      await this.streamModel(request, response);
      return;
    }
    if (method === "GET" && path === "/actions") {
      await this.listActions(response);
      return;
    }
    if (method === "GET" && path === "/mcp") {
      await this.listMcpServers(response);
      return;
    }
    if (method === "GET" && path === "/system/status") {
      await this.getSystemStatus(response);
      return;
    }
    if (method === "GET" && path === "/memory") {
      await this.getMemory(response);
      return;
    }
    if (method === "GET" && path === "/extensions") {
      await this.getExtensions(response);
      return;
    }
    if (method === "GET" && path === "/governed-missions") {
      await this.getGovernedMissions(response);
      return;
    }
    if (method === "POST" && path === "/governed-missions") {
      await this.createGovernedMission(request, response);
      return;
    }
    if (method === "GET" && path.startsWith("/governed-missions/")) {
      await this.getGovernedMissionById(path, response);
      return;
    }
    if (method === "POST" && path.startsWith("/governed-missions/") && path.endsWith("/cancel")) {
      await this.cancelGovernedMission(path, request, response);
      return;
    }
    if (method === "POST" && path.startsWith("/governed-missions/") && path.endsWith("/resume")) {
      await this.resumeGovernedMission(path, request, response);
      return;
    }
    if (method === "GET" && path === "/company-brain/stats") {
      const principal = this.companyBrainPrincipal(request);
      this.writeJson(response, 200, { stats: this.companyBrain.stats(principal) });
      return;
    }
    if (method === "GET" && path === "/company-brain/documents") {
      const principal = this.companyBrainPrincipal(request);
      const includeSuperseded = url.searchParams.get("includeSuperseded") === "true";
      this.writeJson(response, 200, { documents: this.companyBrain.listDocuments(principal, { includeSuperseded }) });
      return;
    }
    if (method === "POST" && path === "/company-brain/documents") {
      const principal = this.companyBrainPrincipal(request);
      await this.handleCompanyBrain(response, async () => {
        const body = await this.readJson(request);
        if (!isRecord(body)) { this.writeError(response, 400, "company_brain.invalid_request", "Request body must be an object."); return; }
        let bytes: Uint8Array | undefined;
        let content: string | undefined;
        let sourceUri = typeof body["sourceUri"] === "string" && body["sourceUri"].trim() ? body["sourceUri"].trim() : "";
        if (typeof body["path"] === "string" && body["path"].trim()) {
          const relPath = body["path"].trim();
          const contained = resolveContainedPath(this.system.config.workspaceRoot, relPath);
          bytes = new Uint8Array(readFileContained(this.system.config.workspaceRoot, relPath));
          if (!sourceUri) sourceUri = `file:///${relative(this.system.config.workspaceRoot, contained).replace(/\\/g, "/")}`;
        } else if (typeof body["base64"] === "string") {
          bytes = new Uint8Array(Buffer.from(body["base64"], "base64"));
        } else if (typeof body["content"] === "string") {
          content = body["content"];
        } else {
          this.writeError(response, 400, "company_brain.invalid_request", "Provide content, base64 bytes, or a workspace path.");
          return;
        }
        const requestedOwner = typeof body["owner"] === "string" && body["owner"].trim() ? body["owner"].trim() : undefined;
        const isAdmin = principal.isAdmin === true || principal.scopes.includes("company-brain:admin") || principal.scopes.includes("*");
        if (requestedOwner !== undefined && requestedOwner !== principal.id && !isAdmin) {
          this.writeError(response, 403, "company_brain.forbidden", "Cannot attribute documents to another owner.");
          return;
        }
        const owner = requestedOwner ?? principal.id;
        const scope = typeof body["scope"] === "string" && body["scope"].trim() ? body["scope"].trim() : "default";
        let accessTags: string[] | undefined;
        if (body["accessTags"] !== undefined) {
          if (!Array.isArray(body["accessTags"]) || body["accessTags"].some((t) => typeof t !== "string")) {
            this.writeError(response, 400, "company_brain.invalid_request", "accessTags must be an array of strings.");
            return;
          }
          accessTags = body["accessTags"] as string[];
        }
        const sourceTypeRaw = body["sourceType"];
        const allowedSourceTypes = ["text", "markdown", "html", "pdf", "docx", "json", "csv", "web"] as const;
        if (sourceTypeRaw !== undefined && (typeof sourceTypeRaw !== "string" || !allowedSourceTypes.includes(sourceTypeRaw as typeof allowedSourceTypes[number]))) {
          this.writeError(response, 400, "company_brain.invalid_request", "sourceType is invalid.");
          return;
        }
        const result = await this.companyBrain.ingest({
          title: typeof body["title"] === "string" ? body["title"] : "",
          sourceUri: sourceUri || "kb://manual-entry",
          ...(typeof sourceTypeRaw === "string" ? { sourceType: sourceTypeRaw as typeof allowedSourceTypes[number] } : {}),
          ...(typeof body["mimeType"] === "string" ? { mimeType: body["mimeType"] } : {}),
          owner, scope, ...(accessTags ? { accessTags } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(bytes !== undefined ? { bytes } : {}),
          principal,
        });
        this.writeJson(response, result.duplicate ? 200 : 201, result);
      });
      return;
    }
    const cbDocMatch = path.match(/^\/company-brain\/documents\/([^/]+)(?:\/(reindex))?$/);
    if (cbDocMatch) {
      const principal = this.companyBrainPrincipal(request);
      const docId = decodeURIComponent(cbDocMatch[1]!);
      if (method === "GET" && !cbDocMatch[2]) {
        const versionRaw = url.searchParams.get("version");
        const version = versionRaw !== null && Number.isFinite(Number(versionRaw)) ? Number(versionRaw) : undefined;
        const result = this.companyBrain.getDocument(docId, principal, version);
        if (!result) { this.writeError(response, 404, "company_brain.not_found", `Document was not found.`); return; }
        this.writeJson(response, 200, result);
        return;
      }
      if (method === "DELETE" && !cbDocMatch[2]) {
        await this.handleCompanyBrain(response, async () => {
          const versionRaw = url.searchParams.get("version");
          const version = versionRaw !== null && Number.isFinite(Number(versionRaw)) ? Number(versionRaw) : undefined;
          const result = await this.companyBrain.deleteDocument(docId, principal, version);
          this.writeJson(response, 200, result);
        });
        return;
      }
      if (method === "PATCH" && !cbDocMatch[2]) {
        await this.handleCompanyBrain(response, async () => {
          const body = await this.readJson(request);
          if (!isRecord(body)) { this.writeError(response, 400, "company_brain.invalid_request", "Request body must be an object."); return; }
          const versionRaw = body["version"];
          const version = typeof versionRaw === "number" && Number.isInteger(versionRaw) ? versionRaw : undefined;
          const result = await this.companyBrain.updateAccess(docId, principal, {
            ...(typeof body["owner"] === "string" ? { owner: body["owner"] } : {}),
            ...(typeof body["scope"] === "string" ? { scope: body["scope"] } : {}),
            ...(Array.isArray(body["accessTags"]) ? { accessTags: body["accessTags"].filter((t): t is string => typeof t === "string") } : {}),
            ...(version !== undefined ? { version } : {}),
          });
          this.writeJson(response, 200, result);
        });
        return;
      }
      if (method === "POST" && cbDocMatch[2] === "reindex") {
        await this.handleCompanyBrain(response, async () => {
          await this.readOptionalJson(request);
          this.writeJson(response, 200, await this.companyBrain.reindex(docId, principal));
        });
        return;
      }
    }
    if (method === "POST" && (path === "/company-brain/search" || path === "/company-brain/answer")) {
      const principal = this.companyBrainPrincipal(request);
      await this.handleCompanyBrain(response, async () => {
        const body = await this.readJson(request);
        if (!isRecord(body) || typeof body["query"] !== "string") {
          this.writeError(response, 400, "company_brain.invalid_request", "Request body must include a non-empty string query.");
          return;
        }
        const modeRaw = body["mode"];
        const mode = modeRaw === "keyword" || modeRaw === "semantic" || modeRaw === "hybrid" ? modeRaw : "hybrid";
        const limitRaw = body["limit"];
        const limit = typeof limitRaw === "number" && Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.floor(limitRaw))) : 8;
        const versionModeRaw = body["versionMode"];
        const versionMode = versionModeRaw === "all" || versionModeRaw === "pinned" ? versionModeRaw : "latest";
        const version = typeof body["version"] === "number" && Number.isInteger(body["version"]) ? body["version"] : undefined;
        const query = {
          query: body["query"], principal, limit, mode, versionMode,
          ...(version !== undefined ? { version } : {}),
        } as const;
        if (path === "/company-brain/answer") {
          this.writeJson(response, 200, await this.companyBrain.answer(query));
        } else {
          this.writeJson(response, 200, await this.companyBrain.search(query));
        }
      });
      return;
    }
    if (method === "POST" && path === "/company-brain/evaluate") {
      this.companyBrainPrincipal(request);
      await this.handleCompanyBrain(response, async () => {
        await this.readOptionalJson(request);
        const result = await runCompanyBrainEvaluation();
        const file = join(this.system.config.dataDir, "company-brain", "evaluation-latest.json");
        mkdirSync(join(this.system.config.dataDir, "company-brain"), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        try { writeFileSync(tmp, JSON.stringify(result, null, 2), "utf8"); renameSync(tmp, file); }
        catch (err) { try { unlinkSync(tmp); } catch {} throw err; }
        this.writeJson(response, 200, result);
      });
      return;
    }
    if (method === "GET" && path === "/company-brain/evaluation") {
      this.companyBrainPrincipal(request);
      const file = join(this.system.config.dataDir, "company-brain", "evaluation-latest.json");
      if (!existsSync(file)) { this.writeJson(response, 200, { available: false, result: null }); return; }
      try { this.writeJson(response, 200, { available: true, result: JSON.parse(readFileSync(file, "utf8")) }); }
      catch { this.writeError(response, 500, "company_brain.evaluation_corrupt", "Stored evaluation result is unreadable."); }
      return;
    }
    if (method === "GET" && path === "/automation/definitions") {
      await this.handleAutomation(response, async () => {
        await this.automation.load();
        this.writeJson(response, 200, { definitions: await this.automation.listDefinitions(), runs: await this.automation.listRuns({ limit: 50 }) });
      });
      return;
    }
    if (method === "POST" && path === "/automation/definitions") {
      await this.handleAutomation(response, async () => {
        const body = await this.readJson(request);
        const definition = await this.automation.createDefinition(body);
        this.writeJson(response, 201, { definition });
      });
      return;
    }
    if (method === "GET" && path.startsWith("/automation/definitions/")) {
      const id = decodeURIComponent(path.slice("/automation/definitions/".length));
      await this.handleAutomation(response, async () => {
        const definition = await this.automation.getDefinition(id);
        if (!definition) { this.writeError(response, 404, "automation.not_found", `Automation definition ${id} was not found.`); return; }
        this.writeJson(response, 200, { definition, runs: await this.automation.listRuns({ definitionId: id, limit: 50 }) });
      });
      return;
    }
    if (method === "PATCH" && path.startsWith("/automation/definitions/")) {
      const id = decodeURIComponent(path.slice("/automation/definitions/".length));
      await this.handleAutomation(response, async () => {
        const body = await this.readJson(request);
        const definition = await this.automation.updateDefinition(id, body);
        this.writeJson(response, 200, { definition });
      });
      return;
    }
    if (method === "DELETE" && path.startsWith("/automation/definitions/")) {
      const id = decodeURIComponent(path.slice("/automation/definitions/".length));
      await this.handleAutomation(response, async () => {
        const result = await this.automation.deleteDefinition(id);
        if (!result.deleted) { this.writeError(response, 404, "automation.not_found", `Automation definition ${id} was not found.`); return; }
        this.writeJson(response, 200, { deleted: true });
      });
      return;
    }
    if (method === "POST" && path.startsWith("/automation/definitions/") && /\/(run|pause|resume|enable|disable)$/.test(path)) {
      const match = path.match(/^\/automation\/definitions\/(.+)\/(run|pause|resume|enable|disable)$/)!;
      const id = decodeURIComponent(match[1]!);
      const action = match[2]!;
      await this.handleAutomation(response, async () => {
        if (action === "run") {
          const body = await this.readOptionalJson(request);
          const opts = isRecord(body) ? {
            ...(typeof body["actor"] === "string" && body["actor"].trim() ? { actor: body["actor"].trim() } : {}),
            ...(typeof body["idempotencyKey"] === "string" && body["idempotencyKey"].trim() ? { idempotencyKey: body["idempotencyKey"].trim() } : {}),
          } : {};
          const result = await this.automation.runNow(id, opts);
          this.writeJson(response, result.duplicate ? 200 : 202, result);
        } else if (action === "pause") { this.writeJson(response, 200, { definition: await this.automation.pause(id) }); }
        else if (action === "resume") { this.writeJson(response, 200, { definition: await this.automation.resume(id) }); }
        else if (action === "enable") { this.writeJson(response, 200, { definition: await this.automation.setEnabled(id, true) }); }
        else { this.writeJson(response, 200, { definition: await this.automation.setEnabled(id, false) }); }
      });
      return;
    }
    if (method === "GET" && path === "/automation/runs") {
      await this.handleAutomation(response, async () => {
        const definitionId = url.searchParams.get("definitionId") ?? undefined;
        const limit = Number(url.searchParams.get("limit") ?? "100");
        this.writeJson(response, 200, { runs: await this.automation.listRuns({ ...(definitionId ? { definitionId } : {}), limit: Number.isFinite(limit) ? limit : 100 }) });
      });
      return;
    }
    if (method === "POST" && path.startsWith("/automation/runs/") && path.endsWith("/cancel")) {
      const id = decodeURIComponent(path.slice("/automation/runs/".length, -"/cancel".length));
      await this.handleAutomation(response, async () => {
        await this.readOptionalJson(request);
        const run = await this.automation.cancelRun(id);
        if (!run) { this.writeError(response, 404, "automation.run_not_found", `Automation run ${id} was not found.`); return; }
        this.writeJson(response, 200, { run });
      });
      return;
    }
    if (method === "POST" && path === "/automation/events") {
      await this.handleAutomation(response, async () => {
        const body = await this.readJson(request);
        if (!isRecord(body) || typeof body["eventType"] !== "string" || !body["eventType"].trim()) {
          this.writeError(response, 400, "automation.invalid_event", "Request body must include a non-empty string eventType.");
          return;
        }
        const payload = isRecord(body["payload"]) ? body["payload"] as Record<string, unknown> : {};
        const runs = await this.automation.triggerEvent(body["eventType"].trim(), payload, {
          ...(typeof body["eventId"] === "string" && body["eventId"].trim() ? { eventId: body["eventId"].trim() } : {}),
          ...(typeof body["actor"] === "string" && body["actor"].trim() ? { actor: body["actor"].trim() } : {}),
        });
        this.writeJson(response, 202, { runs });
      });
      return;
    }
    if (method === "GET" && path === "/settings") {
      this.writeJson(response, 200, this.settings());
      return;
    }
    if (method === "PATCH" && path === "/settings") {
      await this.updateSettings(request, response);
      return;
    }
    if (method === "GET" && path === "/agents") {
      this.writeJson(response, 200, { agents: this.system.workforce.registry.list() });
      return;
    }
    if (method === "GET" && path === "/workspace/tree") {
      await this.getWorkspaceTree(response);
      return;
    }
    if (method === "GET" && path === "/workspace/file") {
      await this.getWorkspaceFile(url.searchParams.get("path"), response);
      return;
    }
    if (method === "GET" && path === "/workspace/git") {
      await this.getWorkspaceGit(response);
      return;
    }
    if (method === "GET" && path === "/dashboard") {
      this.writeText(response, 200, studioHtml(), "text/html; charset=utf-8");
      return;
    }
    if (method === "GET" && path === "/dashboard/styles.css") {
      this.writeText(response, 200, studioStyles(), "text/css; charset=utf-8");
      return;
    }
    if (method === "GET" && path === "/dashboard/app.js") {
      this.writeText(response, 200, studioScript(), "application/javascript; charset=utf-8");
      return;
    }
    if (method === "GET" && path === "/dashboard/state") {
      await this.getDashboardState(response);
      return;
    }
    if (method === "GET" && path === "/events") {
      this.streamEvents(request, response);
      return;
    }

    this.writeError(response, 404, "server.not_found", `Route ${method} ${url.pathname} was not found.`);
  }

  private async createMission(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request);
    if (!isMissionSubmission(body)) {
      this.writeError(response, 400, "mission.invalid_request", "Request body must include a non-empty string goal.");
      return;
    }

    if (body.permissions !== undefined) {
      this.writeError(response, 400, "mission.invalid_permissions", "Mission requests cannot grant permissions.");
      return;
    }
    const id = createId("mission_run");
    const now = new Date().toISOString();
    const actor = body.actor ?? "api-server";
    const record: ApiMissionRecord = {
      id,
      state: "QUEUED",
      goal: body.goal,
      actor,
      missionId: body.missionId,
      iterations: 0,
      mode: body.mode,
      providerId: body.providerId,
      model: body.model,
      safetyMode: body.safetyMode,
      dryRun: body.dryRun ?? false,
      ...(body.constraints && body.constraints.length > 0 ? { constraints: body.constraints } : {}),
      ...(body.acceptanceCriteria && body.acceptanceCriteria.length > 0 ? { acceptanceCriteria: body.acceptanceCriteria } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.missions.set(id, record);
    if (body.dryRun) {
      this.updateMission(id, { state: "COMPLETED", error: "Dry run completed: request was validated and no mission execution was started." });
    } else if (body.mode === "governed" || body.engine === "governed") {
      this.runGovernedMission(id, body.goal, body.constraints, body.acceptanceCriteria);
    } else {
      this.runMission(id, { missionId: body.missionId, goal: body.goal, actor });
    }
    this.writeJson(response, 202, this.missions.get(id));
  }

  private async runMission(id: string, input: MissionSubmission): Promise<void> {
    this.updateMission(id, { state: "RUNNING" });
    const controller = new AbortController();
    this.missionControllers.set(id, controller);
    try {
      const status = await this.system.api.submitMission({ ...input, signal: controller.signal });
      const trace = this.system.api.getTrace(status.loopId);
      this.updateMission(id, {
        state: status.state === "COMPLETED" ? "COMPLETED" : "FAILED",
        missionId: status.missionId,
        taskId: status.taskId,
        loopId: status.loopId,
        traceId: trace?.id,
        iterations: status.iterations,
        error: status.error,
      });
    } catch (error) {
      const cancelled = controller.signal.aborted;
      this.updateMission(id, {
        state: cancelled ? "FAILED" : "FAILED",
        error: cancelled
          ? `Mission cancelled: ${error instanceof Error ? error.message : String(error)}`
          : error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.missionControllers.delete(id);
    }
  }

  /** P1: cancel an in-flight mission by aborting its run; unknown/finished ids fail closed. */
  private async cancelMission(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/missions/".length, -"/cancel".length));
    await this.readOptionalJson(request); // drain body; none expected
    const controller = this.missionControllers.get(id);
    const record = this.missions.get(id);
    if (controller) {
      controller.abort(new Error("Mission cancelled through the Mission API."));
      this.writeJson(response, 202, { id, state: "CANCELLING", note: "Cancellation was requested; the mission record reflects the terminal state shortly." });
      return;
    }
    if (record) {
      this.writeError(response, 409, "mission.not_cancellable", `Mission ${id} is not running (state ${record.state}).`);
      return;
    }
    this.writeError(response, 404, "mission.not_found", `Mission ${id} was not found.`);
  }

  /** P1: resume an interrupted mission through the canonical recovery path. */
  private async resumeMission(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/missions/".length, -"/resume".length));
    await this.readOptionalJson(request);
    const record = this.missions.get(id);
    const resumeTarget = record?.taskId ?? id;
    try {
      const status = await this.system.api.resumeMission(resumeTarget);
      if (record) this.updateMission(id, { state: this.recordStateFromStatus(status.state), loopId: status.loopId, iterations: status.iterations, error: status.error });
      this.writeJson(response, 200, { id, status });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "task.not_found") {
        this.writeError(response, 404, "mission.not_found", `Mission ${id} was not found.`);
        return;
      }
      if (code === "recovery.busy") {
        this.writeError(response, 409, "mission.resume_busy", `Mission ${id} already has an executing owner.`);
        return;
      }
      if (code === "recovery.ownership_conflict" || code === "recovery.reconciliation_required" || code === "recovery.invalid_checkpoint") {
        this.writeError(response, 409, "mission.resume_conflict", error instanceof Error ? error.message : String(error));
        return;
      }
      this.writeError(response, 500, "mission.resume_failed", error instanceof Error ? error.message : String(error));
    }
  }

  private recordStateFromStatus(state: string): ApiMissionRecord["state"] {
    if (state === "COMPLETED") return "COMPLETED";
    if (state === "FAILED") return "FAILED";
    if (state === "RUNNING") return "RUNNING";
    return "QUEUED";
  }

  /** P1: list pending approval requests. Absent queued approver fails closed honestly. */
  private listApprovals(response: ServerResponse): void {
    const approvals = this.system.approvals;
    if (!approvals) {
      this.writeError(response, 404, "approval.queue_unavailable", "This system was not started with a queue-backed approver; approval decisions stay in their original surface.");
      return;
    }
    this.writeJson(response, 200, { approvals: approvals.list() });
  }

  /** P1: submit a human decision on a parked approval. Fails closed on unknown/tampered ids. */
  private async decideApproval(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const approvals = this.system.approvals;
    if (!approvals) {
      this.writeError(response, 404, "approval.queue_unavailable", "This system was not started with a queue-backed approver; approval decisions stay in their original surface.");
      return;
    }
    const suffix = path.endsWith("/approve") ? "/approve" : "/deny";
    const id = decodeURIComponent(path.slice("/approvals/".length, -suffix.length));
    const body = await this.readJson(request);
    if (!isApprovalDecisionRequest(body)) {
      this.writeError(response, 400, "approval.invalid_decision_request", "A decision requires a non-empty human actor; optional reason string.");
      return;
    }
    const outcome = await approvals.decide(id, { approved: suffix === "/approve", decidedBy: body.actor, reason: body.reason });
    if (!outcome.ok) {
      this.writeError(response, outcome.error.code === "approval.not_pending" ? 404 : 409, outcome.error.code, outcome.error.message);
      return;
    }
    this.writeJson(response, 200, outcome.data);
  }

  private async getMission(path: string, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/missions/".length));
    const record = this.missions.get(id);
    if (record) {
      const [trace, evaluation, tasks, evidence] = await Promise.all([
        record.loopId ? Promise.resolve(this.system.api.getTrace(record.loopId)) : Promise.resolve(undefined),
        record.loopId ? Promise.resolve(this.system.api.getEvaluation(record.loopId)) : Promise.resolve(undefined),
        this.system.storage.tasks.list(),
        this.system.learningExperiences.list({ taskId: record.loopId ?? record.id }),
      ]);
      this.writeJson(response, 200, {
        ...record,
        detail: {
          trace: trace ?? null,
          evaluation: evaluation ?? null,
          tasks: tasks.filter((task) => task.id === record.id || task.id === record.loopId || task.id === record.missionId),
          evidence,
          events: this.events.filter((event) => event.taskId === record.id || event.taskId === record.loopId),
        },
      });
      return;
    }
    const mission = this.system.cognitiveSystem.missionManager.get(id);
    if (mission) {
      this.writeJson(response, 200, { mission });
      return;
    }
    this.writeError(response, 404, "mission.not_found", `Mission ${id} was not found.`);
  }

  private getMissionStatus(path: string, response: ServerResponse): void {
    const id = decodeURIComponent(path.slice("/missions/".length, -"/status".length));
    const record = this.missions.get(id);
    if (record) {
      this.writeJson(response, 200, this.statusFromRecord(record));
      return;
    }
    const status = this.system.api.getStatus(id);
    if (status) {
      this.writeJson(response, 200, status);
      return;
    }
    this.writeError(response, 404, "mission.not_found", `Mission ${id} was not found.`);
  }

  private getMissionEvents(path: string, response: ServerResponse): void {
    const id = decodeURIComponent(path.slice("/missions/".length, -"/events".length));
    const record = this.missions.get(id);
    if (!record) {
      this.writeError(response, 404, "mission.not_found", `Mission ${id} was not found.`);
      return;
    }
    this.writeJson(response, 200, {
      events: this.events.filter((event) => event.taskId === record.id || event.taskId === record.loopId),
    });
  }

  private async getTrace(path: string, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/traces/".length));
    const record = this.missions.get(id);
    const trace = record?.loopId ? this.system.api.getTrace(record.loopId) : undefined;
    const persisted = trace ?? await this.system.storage.traces.get(record?.traceId ?? id);
    if (!persisted) {
      this.writeError(response, 404, "trace.not_found", `Trace ${id} was not found.`);
      return;
    }
    this.writeJson(response, 200, persisted);
  }

  /** P1: trace-by-mission lookup over the existing TraceRepository. */
  private async listTracesByMission(missionId: string | null, response: ServerResponse): Promise<void> {
    if (!missionId || !missionId.trim()) {
      this.writeError(response, 400, "trace.mission_required", "Provide ?missionId=… to list traces for one mission.");
      return;
    }
    const traces = await this.system.storage.traces.list({ missionId });
    this.writeJson(response, 200, { missionId, traces });
  }

  /**
   * P7 Audit Center: the governance record, kept deliberately distinct from
   * trace observability. Reads the real audit log through the existing
   * AuditLog; payloads pass the same structural redaction as SSE so secrets
   * never cross this boundary. Authentication is enforced by the server
   * wrapper (same session as every other route — there is no anonymous
   * audit path).
   */
  private async getAuditTrail(limitParam: string | null, response: ServerResponse): Promise<void> {
    const limit = Math.max(1, Math.min(500, Number.parseInt(limitParam ?? "100", 10) || 100));
    const events = await this.system.auditLog.readAll();
    const recent = events.slice(-limit).reverse();
    this.writeJson(response, 200, {
      total: events.length,
      returned: recent.length,
      records: recent.map((event) => ({ ...event, payload: redactEventPayload(event.payload) })),
      note: "Audit is the security/governance record; Trace Center covers mission observability.",
    });
  }

  private companyBrainPrincipal(request: IncomingMessage): Principal {
    const authenticated = this.requestPrincipals.get(request);
    if (!authenticated) {
      throw new HttpError(401, "company_brain.unauthorized", "An authenticated server principal is required for Company Brain operations.");
    }
    return authenticated;
  }

  private async handleCompanyBrain(response: ServerResponse, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      if (error instanceof CompanyBrainValidationError) {
        const status = /not authorized/i.test(error.message) ? 403 : 400;
        this.writeError(response, status, "company_brain.invalid_request", error.message);
        return;
      }
      if (error instanceof Error && /company brain store/.test(error.message)) {
        this.writeError(response, 500, "company_brain.store_error", error.message);
        return;
      }
      throw error;
    }
  }

  private async handleAutomation(response: ServerResponse, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      if (error instanceof AutomationValidationError) {
        this.writeError(response, 400, "automation.invalid_request", error.message);
        return;
      }
      throw error;
    }
  }

  /** Read-only approval decision history from the in-memory event log (redacted). */
  private getApprovalHistory(response: ServerResponse): void {
    const records = this.events
      .filter((event) => event.type === "approval.requested" || event.type === "approval.decided")
      .slice(-100)
      .reverse()
      .map((event) => ({ ...event, payload: redactEventPayload(event.payload) }));
    this.writeJson(response, 200, {
      records,
      note: "Approval history is metadata-only and redacted; pending approvals stay in /approvals.",
    });
  }

  /** Metadata-only skill execution history from the runtime event log. */
  private getSkillHistory(response: ServerResponse): void {
    const records = this.events
      .filter((event) => event.type.startsWith("skill."))
      .slice(-200)
      .reverse()
      .map((event) => ({ ...event, payload: redactEventPayload(event.payload) }));
    this.writeJson(response, 200, {
      records,
      note: "Skill execution history is metadata-only (identity, lifecycle, duration, outcome), redacted at the wire.",
    });
  }

  /** Governed skill invocation through the canonical SkillRuntime: preflight
   *  broker authorization + tool allowlist + bounded sandbox execution. */
  private async executeSkill(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/skills/".length, -"/execute".length));
    const body = await this.readJson(request);
    if (!isRecord(body)) {
      this.writeError(response, 400, "skill.invalid_execute_request", "Request body must be an object with non-empty goal and actor.");
      return;
    }
    const goal = body["goal"];
    const actor = body["actor"];
    const parameters = body["parameters"];
    const missionId = body["missionId"];
    if (typeof goal !== "string" || !goal.trim() || typeof actor !== "string" || !actor.trim()) {
      this.writeError(response, 400, "skill.invalid_execute_request", "Request body must include non-empty string goal and actor.");
      return;
    }
    if (parameters !== undefined && (typeof parameters !== "object" || parameters === null || Array.isArray(parameters))) {
      this.writeError(response, 400, "skill.invalid_execute_request", "parameters must be a JSON object when provided.");
      return;
    }
    if (missionId !== undefined && (typeof missionId !== "string" || !missionId.trim())) {
      this.writeError(response, 400, "skill.invalid_execute_request", "missionId must be a non-empty string when provided.");
      return;
    }
    const known = this.system.skills.getAll().some((record) => record.id === id);
    if (!known) {
      this.writeError(response, 404, "skill.not_found", `Skill ${id} was not found.`);
      return;
    }
    const result = await this.system.skillRuntime.executeSkill(id, {
      goal: goal.trim(),
      parameters: (parameters as JsonObject | undefined) ?? {},
    }, {
      actor: actor.trim(),
      ...(typeof missionId === "string" ? { missionId: missionId.trim() } : {}),
    });
    this.writeJson(response, 200, JSON.parse(redactSecrets(JSON.stringify({
      skillId: id,
      ok: result.ok,
      data: result.data ?? null,
      error: result.error ?? null,
      durationMs: result.durationMs,
      artifacts: result.artifacts ?? [],
    }))) as JsonObject);
  }

  /** Sanitized runtime skill inventory. Evaluation/execution functions never cross this boundary. */
  private listSkills(response: ServerResponse): void {
    const skills = this.system.skills.getAll().map((record) => ({
      id: record.id,
      version: record.manifest.version,
      name: record.manifest.name,
      description: record.manifest.description,
      category: record.manifest.category,
      tags: record.manifest.tags,
      trustLevel: record.manifest.trustLevel ?? null,
      status: record.status,
      source: record.source,
      isDefault: record.isDefault,
      useCount: record.useCount,
      avgDurationMs: record.avgDurationMs,
      lastUsed: record.lastUsed ?? null,
      loadedAt: record.loadedAt,
      requiresPermissions: record.manifest.requiresPermissions,
      requiresTools: record.manifest.requiresTools,
    }));
    const packages = this.system.skillPackages.listInstalled().map((pkg) => ({
      id: pkg.id,
      version: pkg.version,
      name: pkg.manifest.name,
      description: pkg.manifest.description,
      author: pkg.manifest.author,
      trustLevel: pkg.manifest.trustLevel,
      enabled: pkg.enabled,
      installedAt: pkg.installedAt,
      updatedAt: pkg.updatedAt,
      validationValid: pkg.validation.valid,
      validationErrors: pkg.validation.errors,
    }));
    this.writeJson(response, 200, {
      readOnly: true,
      skills,
      packages,
      note: "Runtime skills are discovered/validated by QUACK. Development-time Agent Skills used by OpenCode/Pi are external and hold no runtime authority.",
    });
  }

  /** Runtime harness registry + honest development-harness separation. */
  private listHarnesses(response: ServerResponse): void {
    const registryRecords = this.system.harnessRegistry?.list()
      .filter((entry): entry is HarnessProviderEntry => "metadata" in entry)
      .map((entry) => ({
        id: entry.id,
        name: entry.metadata.name,
        description: entry.metadata.description,
        certification: entry.certification,
        priority: entry.priority,
        tags: entry.tags,
      })) ?? [];
    this.writeJson(response, 200, {
      runtimeHarnesses: registryRecords,
      developmentHarnesses: [
        {
          id: "opencode",
          role: "development-harness",
          runtimeConnected: false,
          note: "Development-time engineering harness configured outside QUACK. Not a QUACK runtime executor.",
        },
        {
          id: "pi",
          role: "development-harness",
          runtimeConnected: false,
          note: "Development-time engineering harness configured outside QUACK. Not a QUACK runtime executor.",
        },
      ],
      note: "QUACK runtime execution stays behind its own broker, isolation, and harness registry; development harnesses never grant authority.",
    });
  }

  private async importSkill(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request);
    if (!isSkillImportRequest(body)) {
      this.writeError(response, 400, "skill.invalid_import_request", "Request body must include a non-empty string path.");
      return;
    }
    const result = await this.system.skillPackages.registerSkillPackage(body.path);
    if (!result.ok) {
      this.writeError(response, result.error.category === "validation" ? 400 : 403, result.error.code, result.error.message);
      return;
    }
    this.writeJson(response, 201, result.data);
  }

  private async enableSkill(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/skills/".length, -"/enable".length));
    const body = await this.readOptionalJson(request);
    if (!isOptionalVersionRequest(body)) {
      this.writeError(response, 400, "skill.invalid_lifecycle_request", "Optional version must be a string.");
      return;
    }
    const result = this.system.skillPackages.enableSkill(id, body.version);
    if (!result.ok) {
      this.writeError(response, result.error.code === "skill_package.not_found" ? 404 : 400, result.error.code, result.error.message);
      return;
    }
    this.writeJson(response, 200, result.data);
  }

  private async disableSkill(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/skills/".length, -"/disable".length));
    const body = await this.readOptionalJson(request);
    if (!isOptionalVersionRequest(body)) {
      this.writeError(response, 400, "skill.invalid_lifecycle_request", "Optional version must be a string.");
      return;
    }
    const result = this.system.skillPackages.disableSkill(id, body.version);
    if (!result.ok) {
      this.writeError(response, result.error.code === "skill_package.not_found" ? 404 : 400, result.error.code, result.error.message);
      return;
    }
    this.writeJson(response, 200, result.data);
  }

  private async listImprovementProposals(response: ServerResponse): Promise<void> {
    const proposals = await this.system.selfModification.listExperiments();
    this.writeJson(response, 200, {
      proposals: [...proposals].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)),
      safety: "Proposal creation does not mutate source files. Explicit human approval only records a decision; materialization and promotion remain separate gates.",
    });
  }

  private async getImprovementProposal(path: string, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/improvement/proposals/".length));
    const proposal = (await this.system.selfModification.listExperiments()).find((candidate) => candidate.id === id);
    if (!proposal) {
      this.writeError(response, 404, "proposal.not_found", `Improvement proposal ${id} was not found.`);
      return;
    }
    this.writeJson(response, 200, proposal);
  }

  private async decideImprovementProposal(path: string, decision: "APPROVE" | "REJECT", request: IncomingMessage, response: ServerResponse): Promise<void> {
    const suffix = decision === "APPROVE" ? "/approve" : "/reject";
    const id = decodeURIComponent(path.slice("/improvement/proposals/".length, -suffix.length));
    const body = await this.readJson(request);
    if (!isProposalDecisionRequest(body)) {
      this.writeError(response, 400, "proposal.invalid_decision_request", "A decision requires confirm: true and a non-empty human actor.");
      return;
    }
    const result = await this.system.selfModification.recordPendingProposalDecision({
      experimentId: id,
      decision,
      actor: body.actor,
      reason: body.reason,
    });
    if (!result.ok) {
      this.writeError(response, result.error.code === "selfmod.not_found" ? 404 : 409, result.error.code, result.error.message);
      return;
    }
    this.writeJson(response, 200, {
      proposal: result.data,
      nextStep: decision === "APPROVE"
        ? "Approved conceptual proposal. No worktree or source mutation has occurred; a separate explicit materialization step is required."
        : "Proposal rejection was persisted. No worktree or source mutation has occurred.",
    });
  }

  private listRecipes(query: string, category: string | undefined, response: ServerResponse): void {
    if (category !== undefined && !isRecipeCategory(category)) {
      this.writeError(response, 400, "recipe.invalid_category", "Recipe category is not supported.");
      return;
    }
    const recipes = query.trim()
      ? this.system.recipes.searchRecipes(query, category ? { category, limit: 50 } : { limit: 50 })
      : this.system.recipes.listRecipes().filter((recipe) => !category || recipe.category === category).map((recipe) => ({ recipe, score: 0, matchedTerms: [] }));
    this.writeJson(response, 200, {
      recipes,
      copyingPolicy: "metadata-and-patterns-only",
    });
  }

  private getRecipe(path: string, response: ServerResponse): void {
    const id = decodeURIComponent(path.slice("/recipes/".length));
    const recipe = this.system.recipes.getRecipe(id);
    if (!recipe) {
      this.writeError(response, 404, "recipe.not_found", `Recipe ${id} was not found.`);
      return;
    }
    this.writeJson(response, 200, recipe);
  }

  private async planRecipe(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/recipes/".length, -"/plan".length));
    const body = await this.readJson(request);
    if (!isRecipePlanRequest(body)) {
      this.writeError(response, 400, "recipe.invalid_plan_request", "A recipe plan requires a non-empty targetStack string.");
      return;
    }
    const plan = this.system.recipes.planFromRecipe(id, body.targetStack);
    if (!plan) {
      this.writeError(response, 404, "recipe.not_found", `Recipe ${id} was not found.`);
      return;
    }
    this.writeJson(response, 200, plan);
  }

  private async listProviders(response: ServerResponse): Promise<void> {
    const ids = this.system.providers.list();
    const providers = await Promise.all(ids.map(async (id) => {
      const provider = this.system.providers.get(id);
      if (!provider.ok) return { id, available: false };
      try {
        return { id, available: true, capabilities: await provider.data.discover() };
      } catch (error) {
        return { id, available: false, error: error instanceof Error ? error.message : String(error) };
      }
    }));
    this.writeJson(response, 200, {
      providers,
      fallbackOrder: ids,
      note: "Provider credentials are never returned by this API.",
    });
  }

  private async testProvider(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request);
    if (!isProviderTestRequest(body)) {
      this.writeError(response, 400, "provider.invalid_test_request", "A provider test requires a non-empty providerId.");
      return;
    }
    const provider = this.system.providers.get(body.providerId);
    if (!provider.ok) {
      this.writeError(response, 404, provider.error.code, provider.error.message);
      return;
    }
    const health = await provider.data.healthCheck();
    this.writeJson(response, 200, { providerId: body.providerId, dryRun: true, ...health });
  }

  /**
   * P4: governed model streaming. Every call resolves provider.invoke through
   * the capability broker (GovernedModelRuntime), chunk text is redacted at
   * this wire boundary before being written or emitted, and each chunk is
   * broadcast as `model.stream.chunk` so any `/events` client (Console) sees
   * the same stream. Denial fails closed before any provider is contacted.
   */
  private async streamModel(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request);
    if (!isModelStreamRequest(body)) {
      this.writeError(response, 400, "model.invalid_stream_request", "A stream requires a non-empty prompt and actor; optional model.");
      return;
    }
    const actor = body.actor;
    const missionId = body.missionId;
    const controller = new AbortController();
    const onClientClose = () => controller.abort(new Error("Client disconnected."));
    request.once("close", onClientClose);
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.write(": governed-stream\n\n");
    let chunksEmitted = 0;
    let lastError: string | undefined;
    try {
      const iterator = this.system.governedModelRuntime.stream(
        { prompt: body.prompt, ...(body.model ? { model: body.model } : {}) },
        { missionId, actor, signal: controller.signal },
      );
      for await (const chunk of iterator) {
        if (controller.signal.aborted) break;
        const text = redactSecrets(chunk.text);
        chunksEmitted += 1;
        const payload: JsonObject = {
          providerId: chunk.providerId, model: chunk.model, text, done: chunk.done,
          ...(chunk.usage ? { usage: { inputTokens: chunk.usage.inputTokens, outputTokens: chunk.usage.outputTokens, ...(chunk.usage.totalTokens !== undefined ? { totalTokens: chunk.usage.totalTokens } : {}) } } : {}),
          ...(missionId ? { missionId } : {}),
        };
        response.write(formatSse({ id: createId("event"), type: "model.stream.chunk", timestamp: new Date().toISOString(), actor, payload } as unknown as QuackEvent));
        void this.system.events.emit("model.stream.chunk", payload, { actor }).catch(() => undefined);
        if (chunk.done) break;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      request.removeListener("close", onClientClose);
    }
    response.write(formatSse({ id: createId("event"), type: "model.stream.chunk", timestamp: new Date().toISOString(), actor,
      payload: { providerId: "runtime", model: body.model ?? "auto", text: "", done: true, ...(missionId ? { missionId } : {}), ...(lastError ? { error: redactSecrets(lastError) } : {}), ...(chunksEmitted === 0 && lastError ? { denied: true } : {}) } } as unknown as QuackEvent));
    response.end();
  }

  private async getExtensions(response: ServerResponse): Promise<void> {
    // P10.14 server surface: metadata-only extension catalog. Package
    // content, entry file bodies, and secrets never cross this boundary;
    // records are redacted at the wire like every other surface.
    try {
      const records = await this.system.ecosystem.list();
      this.writeJson(response, 200, {
        readOnly: true,
        extensions: records.map((record) => JSON.parse(redactSecrets(JSON.stringify({
          id: record.id,
          version: record.version,
          kind: record.manifest.kind,
          name: record.manifest.name,
          lifecycle: record.lifecycle,
          signatureState: record.signatureState,
          provenance: { kind: record.provenance.kind },
          declaredCapabilities: record.manifest.capabilities,
          declaredPermissions: record.manifest.permissions,
          dependencyCount: record.manifest.dependencies.length,
          integrityState: record.packageDigest === record.manifest.integrity.digest ? "MATCHED" : "MISMATCHED",
          installedAt: record.installedAt,
        }))) as JsonObject),
      });
    } catch {
      // Malformed registry state fails closed — honest empty surface, never
      // a fabricated catalog.
      this.writeJson(response, 200, { readOnly: true, extensions: [] });
    }
  }

  private async getGovernedMissions(response: ServerResponse): Promise<void> {
    // P11 server surface: metadata-only governed mission runs. Prompts,
    // model output, action arguments, and secrets never cross this
    // boundary; records are already redacted at persistence and are
    // re-redacted at the wire like every other surface.
    // P14 (ADR 0048): each run also carries its durable recovery state —
    // checkpoint recovery status, safe continuation point, and ambiguous
    // step (when recovery parked the mission). Inspection only.
    try {
      const runs = await this.system.governedMissionLoop.listRuns();
      const withRecovery = await Promise.all(runs.map(async (run) => {
        const checkpoint = await this.system.governedMissionLoop.getCheckpoint(run.missionId).catch(() => undefined);
        const recovery = await this.system.governedMissionLoop.inspectRecovery(run.missionId).catch(() => undefined);
        return JSON.parse(redactSecrets(JSON.stringify({
          missionId: run.missionId,
          runId: run.runId,
          state: run.currentState ?? "RUNNING",
          stopReason: run.stopReason ?? null,
          iterations: run.iterations.length,
          startedAt: run.startedAt,
          endedAt: run.endedAt ?? null,
          // P14 recovery fields (metadata only).
          recovery: recovery ? {
            state: recovery.state,
            nextStepIndex: recovery.nextStepIndex,
            lastSettledStep: recovery.lastSettledStep,
            ambiguousStep: recovery.ambiguousStep,
          } : null,
          checkpoint: checkpoint ? {
            version: checkpoint.version,
            recovery: checkpoint.recovery,
            nextStepIndex: checkpoint.nextStepIndex,
            recordedAt: checkpoint.recordedAt,
            usage: checkpoint.usage,
          } : null,
          steps: run.iterations.map((step) => ({
            step: step.index,
            capability: step.selectedAction?.capability ?? null,
            status: step.executionResult?.actionResult.status ?? null,
            verification: step.verification?.status ?? null,
            decision: step.permissionDecision?.decision ?? null,
            // P12 (ADR 0046): honest execution/isolation state, metadata-only.
            executionState: step.observations["executionState"] ?? null,
            isolation: step.observations["isolation"] ?? null,
            // P13 (ADR 0047): backend identity + verification provenance.
            backend: step.observations["backend"] ?? null,
            code: step.observations["code"] ?? null,
            stopReason: step.stopReason ?? null,
          })),
        }))) as JsonObject;
      }));
      this.writeJson(response, 200, { readOnly: true, runs: withRecovery });
    } catch {
      // Malformed store state fails closed — honest empty surface.
      this.writeJson(response, 200, { readOnly: true, runs: [] });
    }
  }

  private async createGovernedMission(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request);
    if (!isRecord(body)) {
      this.writeError(response, 400, "governed_mission.invalid_request", "Request body must be an object.");
      return;
    }
    const rawGoal = body["objective"] ?? body["goal"];
    if (typeof rawGoal !== "string" || !rawGoal.trim()) {
      this.writeError(response, 400, "governed_mission.invalid_request", "Request body must include a non-empty string 'objective' or 'goal'.");
      return;
    }
    const objective = rawGoal.trim();
    const actor = typeof body["actor"] === "string" && body["actor"].trim() ? body["actor"].trim() : "api-operator";
    let missionId: string;
    if (body["missionId"] !== undefined) {
      if (typeof body["missionId"] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(body["missionId"].trim())) {
        this.writeError(response, 400, "governed_mission.invalid_mission_id", "missionId must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.");
        return;
      }
      missionId = body["missionId"].trim();
    } else {
      missionId = `gov_${createId("mission")}`;
    }
    const constraints = Array.isArray(body["constraints"])
      ? body["constraints"].filter((c): c is string => typeof c === "string" && c.trim().length > 0)
      : undefined;
    const acceptanceCriteria = Array.isArray(body["acceptanceCriteria"])
      ? body["acceptanceCriteria"].filter((c): c is string => typeof c === "string" && c.trim().length > 0)
      : undefined;
    if (body["permissions"] !== undefined) {
      this.writeError(response, 400, "governed_mission.invalid_permissions", "Mission requests cannot grant permissions.");
      return;
    }

    const id = missionId;
    if (this.missions.has(id)) {
      this.writeError(response, 409, "governed_mission.duplicate_id", `Mission '${id}' already exists.`);
      return;
    }
    const existingRuns = await this.system.governedMissionLoop.listRuns().catch(() => []);
    if (this.missions.has(id) || existingRuns.some((r) => r.missionId === id)) {
      this.writeError(response, 409, "governed_mission.duplicate_id", `Mission '${id}' already exists.`);
      return;
    }
    const now = new Date().toISOString();
    const record: ApiMissionRecord = {
      id,
      state: "RUNNING",
      goal: objective,
      actor,
      missionId,
      iterations: 0,
      mode: "governed",
      safetyMode: "supervised",
      dryRun: false,
      ...(constraints && constraints.length > 0 ? { constraints } : {}),
      ...(acceptanceCriteria && acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.missions.set(id, record);

    this.runGovernedMission(id, objective, constraints, acceptanceCriteria);

    this.writeJson(response, 202, {
      id,
      missionId,
      state: "RUNNING",
      objective,
      actor,
      mode: "governed",
      createdAt: now,
    });
  }

  private runGovernedMission(
    id: string,
    objective: string,
    constraints?: readonly string[],
    acceptanceCriteria?: readonly string[],
  ): void {
    const controller = new AbortController();
    this.missionControllers.set(id, controller);
    const effectiveObjective = acceptanceCriteria && acceptanceCriteria.length > 0
      ? `${objective}\n\nAcceptance criteria:\n${acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
      : objective;

    void (async () => {
      try {
        const result = await this.system.governedMissionLoop.run({
          missionId: id,
          objective: effectiveObjective,
          constraints,
          signal: controller.signal,
        });
        if (result.ok) {
          const { run, finalState } = result.data;
          this.updateMission(id, {
            state: finalState === "SUCCEEDED" ? "COMPLETED" : "FAILED",
            iterations: run.iterations.length,
            stopReason: run.stopReason ?? null,
          });
        } else {
          this.updateMission(id, {
            state: "FAILED",
            error: result.error.message,
          });
        }
      } catch (err) {
        const cancelled = controller.signal.aborted;
        this.updateMission(id, {
          state: "FAILED",
          error: cancelled ? `Governed mission cancelled: ${err instanceof Error ? err.message : String(err)}` : (err instanceof Error ? err.message : String(err)),
        });
      } finally {
        this.missionControllers.delete(id);
      }
    })();
  }

  private async getGovernedMissionById(path: string, response: ServerResponse): Promise<void> {
    const missionId = decodeURIComponent(path.slice("/governed-missions/".length));
    try {
      const runs = await this.system.governedMissionLoop.listRuns();
      const run = runs.find((r) => r.missionId === missionId);
      if (!run) {
        this.writeError(response, 404, "governed_mission.not_found", `Governed mission ${missionId} was not found.`);
        return;
      }
      const checkpoint = await this.system.governedMissionLoop.getCheckpoint(missionId).catch(() => undefined);
      const recovery = await this.system.governedMissionLoop.inspectRecovery(missionId).catch(() => undefined);
      this.writeJson(response, 200, JSON.parse(redactSecrets(JSON.stringify({
        missionId: run.missionId,
        runId: run.runId,
        state: run.currentState ?? "RUNNING",
        stopReason: run.stopReason ?? null,
        iterations: run.iterations.length,
        startedAt: run.startedAt,
        endedAt: run.endedAt ?? null,
        recovery: recovery ? {
          state: recovery.state,
          nextStepIndex: recovery.nextStepIndex,
          lastSettledStep: recovery.lastSettledStep,
          ambiguousStep: recovery.ambiguousStep,
        } : null,
        checkpoint: checkpoint ? {
          version: checkpoint.version,
          recovery: checkpoint.recovery,
          nextStepIndex: checkpoint.nextStepIndex,
          recordedAt: checkpoint.recordedAt,
          usage: checkpoint.usage,
        } : null,
        steps: run.iterations.map((step) => ({
          step: step.index,
          capability: step.selectedAction?.capability ?? null,
          status: step.executionResult?.actionResult.status ?? null,
          verification: step.verification?.status ?? null,
          decision: step.permissionDecision?.decision ?? null,
          executionState: step.observations["executionState"] ?? null,
          isolation: step.observations["isolation"] ?? null,
          backend: step.observations["backend"] ?? null,
          code: step.observations["code"] ?? null,
          stopReason: step.stopReason ?? null,
        })),
      }))));
    } catch (err) {
      this.writeError(response, 500, "governed_mission.query_failed", err instanceof Error ? err.message : String(err));
    }
  }

  private async cancelGovernedMission(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/governed-missions/".length, -"/cancel".length));
    await this.readOptionalJson(request);
    const controller = this.missionControllers.get(id);
    const record = this.missions.get(id);
    if (controller) {
      controller.abort(new Error("Mission cancelled through the Governed Mission API."));
      this.writeJson(response, 202, { id, state: "CANCELLING", note: "Cancellation was requested; the governed mission record reflects the terminal state shortly." });
      return;
    }
    if (record) {
      this.writeError(response, 409, "governed_mission.not_cancellable", `Governed mission ${id} is not running (state ${record.state}).`);
      return;
    }
    this.writeError(response, 404, "governed_mission.not_found", `Governed mission ${id} was not found.`);
  }

  private async resumeGovernedMission(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = decodeURIComponent(path.slice("/governed-missions/".length, -"/resume".length));
    const body = await this.readOptionalJson(request);
    const record = this.missions.get(id);
    const objective = record?.goal ?? (isRecord(body) && typeof body["objective"] === "string" ? body["objective"] : "Resume interrupted mission");


    this.updateMission(id, { state: "RUNNING" });
    this.runGovernedMission(id, objective);
    this.writeJson(response, 202, { id, state: "RUNNING", note: "Governed mission resume dispatched through the recovery path." });
  }

  private async getMemory(response: ServerResponse): Promise<void> {
    const [missionMemory, evidenceMemory, identityMemory, tasks, semantic] = await Promise.all([
      this.system.memory.search({ limit: 100 }),
      this.system.learningExperiences.list(),
      this.system.identityMemory.search(undefined, 100),
      this.system.storage.tasks.list(),
      this.system.semanticMemory ? this.system.semanticMemory.list().then((records) => records.slice(0, 100)) : Promise.resolve([]),
    ]);
    // P9.23: semantic memory inspection is metadata + content by explicit
    // record (same authority as the canonical store); payloads redacted at
    // the boundary like every other memory surface.
    this.writeJson(response, 200, {
      readOnly: true,
      mission: missionMemory,
      evidence: evidenceMemory,
      decisions: this.system.decisionMemory.getAllDecisions(),
      failures: this.events.filter((event) => event.type.endsWith(".failed")),
      skills: this.system.skills.getAll().map((skill) => ({ id: skill.id, version: skill.manifest.version, status: skill.status, useCount: skill.useCount })),
      recipes: this.system.recipes.listRecipes(),
      identity: identityMemory,
      tasks,
      semantic: {
        records: semantic.map((record) => JSON.parse(redactSecrets(JSON.stringify({
          memoryId: record.memoryId,
          scope: record.scope,
          owner: record.owner,
          contentPreview: record.content.length > 200 ? `${record.content.slice(0, 200)}...` : record.content,
          contentHash: record.contentHash,
          provenance: record.provenance,
          lifecycle: record.lifecycle,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          embedding: record.embedding ? {
            providerId: record.embedding.providerId,
            model: record.embedding.model,
            embeddingVersion: record.embedding.embeddingVersion,
            dimensions: record.embedding.dimensions,
          } : null,
        }))) as JsonObject),
        stats: this.system.semanticMemory ? JSON.parse(redactSecrets(JSON.stringify(this.system.semanticMemory.stats()))) as JsonObject : { recordCount: 0, embeddingsEnabled: false },
      },
    });
  }

  private settings(): JsonObject {
    const improvement = this.system.improvementCoordinator.getConfig();
    const researchAdapter = this.system.researchTool.getStatus();
    return {
      improvement: {
        enabled: improvement.enabled,
        autoEvaluate: improvement.autoEvaluate,
        minimumEvidence: improvement.minimumEvidence,
        cooldownMs: improvement.cooldownMs,
      },
      selfModification: {
        approvalRequired: true,
        worktreeIsolation: true,
        automaticMutation: false,
        automaticMerge: false,
      },
      researchAdapter: {
        enabled: researchAdapter.enabled,
        configured: researchAdapter.configured,
        timeoutMs: researchAdapter.timeoutMs,
        maxResults: researchAdapter.maxResults,
        maxOutputChars: researchAdapter.maxOutputChars,
      },
      safety: {
        permissions: [...this.system.config.permissions],
        providerCredentialsExposed: false,
      },
    };
  }

  private async updateSettings(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await this.readJson(request);
    if (!isSettingsPatch(body)) {
      this.writeError(response, 400, "settings.invalid_request", "Only validated improvement settings may be updated.");
      return;
    }
    if (body.selfModificationApprovalRequired === false) {
      this.writeError(response, 409, "settings.approval_required", "Self-modification approval cannot be disabled through Studio.");
      return;
    }
    if (body.improvement) this.system.improvementCoordinator.updateConfig(body.improvement);
    this.writeJson(response, 200, this.settings());
  }

  private streamEvents(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.write(": connected\n\n");
    const detach = this.system.events.onAny((event) => {
      if (!response.writableEnded) response.write(formatSse(event));
    });
    this.streamClients.add(response);
    request.on("close", () => {
      detach();
      this.streamClients.delete(response);
    });
  }

  private health(): JsonObject {
    return {
      ok: true,
      service: "quack-api-server",
      activeMissions: [...this.missions.values()].filter((mission) => mission.state === "RUNNING" || mission.state === "QUEUED").length,
      skills: this.system.skills.count(),
      agents: this.system.workforce.registry.list().length,
      dataDir: this.system.config.dataDir,
      workspaceRoot: this.system.config.workspaceRoot,
    };
  }

  private async getDashboardState(response: ServerResponse): Promise<void> {
    const [traces, evaluations] = await Promise.all([
      this.system.storage.traces.list(),
      this.system.storage.evaluations.list(),
    ]);
    this.writeJson(response, 200, buildDashboardState({
      missions: this.listMissionRecords(),
      agents: this.system.workforce.registry.list(),
      skills: this.system.skills.getAll(),
      traces,
      evaluations,
      events: this.events,
    }));
  }

  private listMissionRecords(): ApiMissionRecord[] {
    const records = [...this.missions.values()];
    const existingMissionIds = new Set(records.flatMap((record) => record.missionId ? [record.missionId] : []));
    for (const mission of this.system.cognitiveSystem.missionManager.getAll()) {
      if (existingMissionIds.has(mission.id)) continue;
      records.push({
        id: mission.id,
        state: stateFromMissionStatus(mission.status),
        goal: `${mission.name}: ${mission.description}`,
        actor: mission.owner,
        missionId: mission.id,
        iterations: 0,
        createdAt: mission.createdAt,
        updatedAt: mission.completedAt ?? mission.createdAt,
      });
    }
    return records.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  }

  private statusFromRecord(record: ApiMissionRecord): MissionStatus {
    return {
      missionId: record.missionId,
      loopId: record.id,
      state: record.state,
      iterations: record.iterations,
      error: record.error,
    };
  }

  private updateMission(id: string, patch: Partial<ApiMissionRecord>): void {
    const existing = this.missions.get(id);
    if (!existing) return;
    this.missions.set(id, {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
  }

  private async readJson(request: IncomingMessage): Promise<unknown> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.byteLength;
      if (size > this.requestBodyLimitBytes) {
        throw new HttpError(413, "request.too_large", "Request body exceeds the configured size limit.");
      }
      chunks.push(buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new HttpError(400, "request.invalid_json", "Request body must be valid JSON.");
    }
  }

  private async readOptionalJson(request: IncomingMessage): Promise<unknown> {
    const length = request.headers["content-length"];
    if (length === undefined || length === "0") return {};
    return this.readJson(request);
  }

  private writeJson(response: ServerResponse, status: number, payload: unknown): void {
    if (response.headersSent) return;
    const body = JSON.stringify(payload, null, 2);
    if (Buffer.byteLength(body, "utf8") > this.responseBodyLimitBytes) {
      const limited = JSON.stringify({ error: { code: "response.too_large", message: "Response exceeds the configured size limit.", status: 507 } });
      response.writeHead(507, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(limited) });
      response.end(limited);
      return;
    }
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
    response.end(body);
  }

  private writeText(response: ServerResponse, status: number, payload: string, contentType: string): void {
    if (response.headersSent) return;
    if (Buffer.byteLength(payload, "utf8") > this.responseBodyLimitBytes) throw new HttpError(507, "response.too_large", "Response exceeds the configured size limit.");
    response.writeHead(status, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(payload) });
    response.end(payload);
  }

  private writeError(response: ServerResponse, status: number, code: string, message: string): void {
    this.writeJson(response, status, { error: { code, message, status } } satisfies ApiErrorResponse);
  }

  private async listActions(response: ServerResponse): Promise<void> {
    const providers = await Promise.all(this.system.actionProviders.list().map(async (provider) => {
      const metadata = provider.metadata();
      const [health, actions] = await Promise.all([
        provider.health().catch((error) => ({ status: "OFFLINE" as const, checkedAt: new Date().toISOString(), message: error instanceof Error ? error.message : String(error) })),
        provider.discoverActions().catch(() => []),
      ]);
      return { metadata, health, actions };
    }));
    const executions = await this.system.storage.actionExecutions.list(100);
    this.writeJson(response, 200, {
      providers,
      executions,
      ambiguous: executions.filter((record) => ["EXECUTING", "UNKNOWN_EXTERNAL_STATE", "RECONCILING"].includes(record.state)),
      note: "Action results may be inspected here; secrets and approval credentials are never returned.",
    });
  }

  private async listMcpServers(response: ServerResponse): Promise<void> {
    const servers = await Promise.all(this.system.mcpServers.list().map(async (server) => ({
      metadata: server.metadata(),
      enabled: server.isEnabled(),
      health: await server.health(),
    })));
    this.writeJson(response, 200, { servers, supportedTransports: ["stdio", "streamable-http"], legacySse: false });
  }

  private async getWorkspaceTree(response: ServerResponse): Promise<void> {
    const root = this.system.config.workspaceRoot;
    const ignoreSet = new Set(["node_modules", ".git", "dist", ".gemini", "coverage", ".next", ".turbo"]);
    const buildTree = (dir: string, depth: number = 0): unknown[] => {
      if (depth > 4) return [];
      try {
        assertNoReparsePoints(root, dir);
        const entries = readdirSync(dir, { withFileTypes: true });
        const items = [];
        for (const entry of entries) {
          if (ignoreSet.has(entry.name)) continue;
          if (entry.isSymbolicLink()) continue;
          const fullPath = join(dir, entry.name);
          try {
            assertNoReparsePoints(root, fullPath);
          } catch {
            continue;
          }
          const relPath = relative(root, fullPath).replace(/\\/g, "/");
          if (entry.isDirectory()) {
            items.push({
              name: entry.name,
              path: relPath,
              type: "directory",
              children: buildTree(fullPath, depth + 1),
            });
          } else if (entry.isFile()) {
            let size = 0;
            try {
              const st = lstatSync(fullPath);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              size = st.size;
            } catch {
              continue;
            }
            items.push({
              name: entry.name,
              path: relPath,
              type: "file",
              size,
            });
          }
        }
        return items;
      } catch {
        return [];
      }
    };
    this.writeJson(response, 200, { root, tree: buildTree(root) });
  }

  private async getWorkspaceFile(rawPath: string | null, response: ServerResponse): Promise<void> {
    if (!rawPath) {
      this.writeError(response, 400, "workspace.invalid_path", "Path query parameter required.");
      return;
    }
    const root = this.system.config.workspaceRoot;
    try {
      const target = resolveContainedPath(root, rawPath);
      assertNoReparsePoints(root, target);
      const stats = lstatSync(target);
      if (stats.isDirectory()) {
        this.writeError(response, 400, "workspace.is_directory", `${rawPath} is a directory.`);
        return;
      }
      if (stats.size > 1024 * 1024) {
        this.writeError(response, 400, "workspace.file_too_large", `File exceeds 1MB preview limit.`);
        return;
      }
      const buffer = readFileContained(root, rawPath);
      if (buffer.byteLength > 1024 * 1024) {
        this.writeError(response, 400, "workspace.file_too_large", `File exceeds 1MB preview limit.`);
        return;
      }
      const rel = relative(resolve(root), target).replace(/\\/g, "/");
      this.writeJson(response, 200, {
        path: rel,
        size: buffer.byteLength,
        content: buffer.toString("utf-8"),
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException & { code?: string })?.code;
      if (code === "workspace.path_outside_root") {
        this.writeError(response, 403, "workspace.path_outside_root", err instanceof Error ? err.message : "Permission denied.");
        return;
      }
      if (code === "ENOENT") {
        this.writeError(response, 404, "workspace.file_not_found", `File ${rawPath} not found within workspace.`);
        return;
      }
      this.writeError(response, 500, "workspace.read_error", err instanceof Error ? err.message : String(err));
    }
  }

  private async getWorkspaceGit(response: ServerResponse): Promise<void> {
    const root = this.system.config.workspaceRoot;
    try {
      const branchRes = await executeProcess({
        command: "git",
        args: ["branch", "--show-current"],
        workingDirectory: root,
        environment: { PATH: process.env["PATH"] ?? "" },
        timeoutMs: 3000,
      });
      const branch = branchRes.stdout.trim();

      const statusRes = await executeProcess({
        command: "git",
        args: ["status", "--porcelain"],
        workingDirectory: root,
        environment: { PATH: process.env["PATH"] ?? "" },
        timeoutMs: 3000,
      });
      const statusOut = statusRes.stdout.trim();
      const lines = statusOut ? statusOut.split("\n") : [];
      const modified: string[] = [];
      const untracked: string[] = [];
      for (const line of lines) {
        const file = line.slice(3).trim();
        if (line.startsWith("??")) untracked.push(file);
        else modified.push(file);
      }
      this.writeJson(response, 200, {
        branch: branch || "main",
        clean: lines.length === 0,
        modified,
        untracked,
      });
    } catch {
      this.writeJson(response, 200, {
        branch: "detached",
        clean: true,
        modified: [],
        untracked: [],
      });
    }
  }

  private async getSystemStatus(response: ServerResponse): Promise<void> {
    const actions = await this.system.storage.actionExecutions.list(500);
    this.writeJson(response, 200, {
      runtime: this.health(),
      setup: {
        nvidia: process.env["NVIDIA_API_KEY"] ? "AVAILABLE" : "NEEDS_SETUP",
        ollama: this.system.providers.list().includes("provider.ollama") ? "AVAILABLE" : "NEEDS_SETUP",
        browser: this.system.browser.metadata().boundary === "local" ? "AVAILABLE" : "UNAVAILABLE",
      },
      safety: {
        networkDefault: "DENY",
        loopbackOnly: isLoopbackHost(this.host),
        authentication: this.authentication,
        csrfProtection: true,
      },
      actions: {
        total: actions.length,
        awaitingApproval: actions.filter((record) => record.state === "AWAITING_APPROVAL").length,
        ambiguous: actions.filter((record) => ["EXECUTING", "UNKNOWN_EXTERNAL_STATE", "RECONCILING"].includes(record.state)).length,
      },
      mcp: { configured: this.system.mcpServers.list().length },
    });
  }

  private applySecureHeaders(response: ServerResponse): void {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    response.setHeader("Cache-Control", "no-store");
  }

  private enforceRateLimit(request: IncomingMessage): void {
    const key = request.socket.remoteAddress ?? "unknown";
    const current = Date.now();
    const window = this.rateWindows.get(key);
    if (!window || current - window.startedAt >= 60_000) {
      this.rateWindows.set(key, { startedAt: current, count: 1 });
      return;
    }
    window.count += 1;
    if (window.count > this.rateLimitPerMinute) throw new HttpError(429, "request.rate_limited", "Local API rate limit exceeded.");
  }

  private validateHost(request: IncomingMessage): void {
    const raw = request.headers.host ?? "";
    let hostname: string;
    try { hostname = new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, "").toLowerCase(); }
    catch { throw new HttpError(400, "request.invalid_host", "Host header is invalid."); }
    if (!isLoopbackHost(hostname) && hostname !== this.host.toLowerCase()) throw new HttpError(403, "request.host_denied", "Host header is not allowed.");
  }

  private validateOrigin(request: IncomingMessage): void {
    const origin = request.headers.origin;
    if (!origin) return;
    const own = this.address().url;
    if (origin !== own && !this.allowedOrigins.has(origin)) throw new HttpError(403, "request.origin_denied", "Cross-origin access to QUACK is denied.");
  }

  private requireAuthentication(request: IncomingMessage, method: string): string {
    if (!this.authentication) return "";
    const authorization = request.headers.authorization;
    const cookie = parseCookie(request.headers.cookie ?? "", "quack_session");
    let matchedToken: string | undefined;
    let matchedPrincipal: Principal | undefined;

    for (const [tok, p] of this.companyBrainPrincipals.entries()) {
      if (matchesAuthorization(authorization, tok) || (cookie && safeEqual(cookie, tok))) {
        matchedToken = tok;
        matchedPrincipal = p;
        break;
      }
    }
    if (!matchedToken && (matchesAuthorization(authorization, this.authToken) || (cookie && safeEqual(cookie, this.authToken)))) {
      matchedToken = this.authToken;
      matchedPrincipal = this.defaultOperatorPrincipal;
    }
    if (!matchedToken || !matchedPrincipal) {
      throw new HttpError(401, "request.unauthorized", "A valid local QUACK session is required.");
    }
    if (method !== "GET" && method !== "HEAD" && (cookie || authorization?.startsWith("Basic ")) && request.headers["x-quack-csrf"] !== "1") {
      throw new HttpError(403, "request.csrf_denied", "State-changing browser requests require the QUACK CSRF header.");
    }
    this.requestPrincipals.set(request, matchedPrincipal);
    return matchedToken;
  }

  private issueDashboardSession(response: ServerResponse, token = this.authToken): void {
    if (!this.authentication || !token) return;
    response.setHeader("Set-Cookie", `quack_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`);
  }
}

export function createApiServer(config: ApiServerConfig = {}): QuackHttpServer {
  return new QuackHttpServer(config);
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function isPublicRoute(method: string, path: string): boolean {
  return method === "GET" && (path === "/health" || path === "/dashboard" || path === "/dashboard/styles.css" || path === "/dashboard/app.js");
}

function parseCookie(header: string, name: string): string | undefined {
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return undefined;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface StudioMissionSubmission extends MissionSubmission {
  readonly mode?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly providerId?: string;
  readonly model?: string;
  readonly safetyMode?: string;
  readonly dryRun?: boolean;
}

function isMissionSubmission(value: unknown): value is StudioMissionSubmission {
  if (!isRecord(value)) return false;
  return typeof value["goal"] === "string" &&
    value["goal"].trim().length > 0 &&
    (value["actor"] === undefined || typeof value["actor"] === "string") &&
    (value["missionId"] === undefined || typeof value["missionId"] === "string") &&
    (value["engine"] === undefined || typeof value["engine"] === "string") &&
    (value["mode"] === undefined || typeof value["mode"] === "string") &&
    (value["providerId"] === undefined || typeof value["providerId"] === "string") &&
    (value["model"] === undefined || typeof value["model"] === "string") &&
    (value["safetyMode"] === undefined || typeof value["safetyMode"] === "string") &&
    (value["dryRun"] === undefined || typeof value["dryRun"] === "boolean") &&
    (value["acceptanceCriteria"] === undefined || (Array.isArray(value["acceptanceCriteria"]) && value["acceptanceCriteria"].every((c) => typeof c === "string"))) &&
    (value["permissions"] === undefined || (Array.isArray(value["permissions"]) && value["permissions"].every((p) => typeof p === "string"))) &&
    (value["constraints"] === undefined || (Array.isArray(value["constraints"]) && value["constraints"].every((c) => typeof c === "string")));
}

function isSkillImportRequest(value: unknown): value is { readonly path: string } {
  return isRecord(value) && typeof value["path"] === "string" && value["path"].trim().length > 0;
}

function isOptionalVersionRequest(value: unknown): value is { readonly version?: string } {
  return isRecord(value) && (value["version"] === undefined || typeof value["version"] === "string");
}

function isProposalDecisionRequest(value: unknown): value is { readonly confirm: true; readonly actor: string; readonly reason?: string } {
  return isRecord(value) && value["confirm"] === true && typeof value["actor"] === "string" && value["actor"].trim().length > 0 &&
    (value["reason"] === undefined || typeof value["reason"] === "string");
}

function isApprovalDecisionRequest(value: unknown): value is { readonly actor: string; readonly reason?: string } {
  return isRecord(value) && typeof value["actor"] === "string" && value["actor"].trim().length > 0 &&
    (value["reason"] === undefined || typeof value["reason"] === "string");
}

function isModelStreamRequest(value: unknown): value is { readonly prompt: string; readonly actor: string; readonly model?: string; readonly missionId?: string } {
  return isRecord(value) && typeof value["prompt"] === "string" && value["prompt"].trim().length > 0 &&
    typeof value["actor"] === "string" && value["actor"].trim().length > 0 &&
    (value["model"] === undefined || typeof value["model"] === "string") &&
    (value["missionId"] === undefined || typeof value["missionId"] === "string");
}

function isRecipeCategory(value: string): value is AppRecipeCategory {
  return ["rag_app", "agent_app", "multi_agent_app", "voice_agent", "browser_agent", "research_agent", "coding_agent", "data_analysis_agent", "automation_agent", "robotics_agent", "startup_saas_agent"].includes(value);
}

function isRecipePlanRequest(value: unknown): value is { readonly targetStack: string } {
  return isRecord(value) && typeof value["targetStack"] === "string" && value["targetStack"].trim().length > 0;
}

function isProviderTestRequest(value: unknown): value is { readonly providerId: string } {
  return isRecord(value) && typeof value["providerId"] === "string" && value["providerId"].trim().length > 0;
}

interface SettingsPatch {
  readonly improvement?: {
    readonly enabled?: boolean;
    readonly autoEvaluate?: boolean;
    readonly minimumEvidence?: number;
    readonly cooldownMs?: number;
  };
  readonly selfModificationApprovalRequired?: boolean;
}

function isSettingsPatch(value: unknown): value is SettingsPatch {
  if (!isRecord(value)) return false;
  if (value["selfModificationApprovalRequired"] !== undefined && typeof value["selfModificationApprovalRequired"] !== "boolean") return false;
  const improvement = value["improvement"];
  if (improvement === undefined) return true;
  if (!isRecord(improvement)) return false;
  return (improvement["enabled"] === undefined || typeof improvement["enabled"] === "boolean") &&
    (improvement["autoEvaluate"] === undefined || typeof improvement["autoEvaluate"] === "boolean") &&
    (improvement["minimumEvidence"] === undefined || (typeof improvement["minimumEvidence"] === "number" && Number.isFinite(improvement["minimumEvidence"]) && improvement["minimumEvidence"] >= 0)) &&
    (improvement["cooldownMs"] === undefined || (typeof improvement["cooldownMs"] === "number" && Number.isFinite(improvement["cooldownMs"]) && improvement["cooldownMs"] >= 0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatSse(event: QuackEvent): string {
  // Redaction happens at the wire boundary: payload strings are scrubbed
  // before crossing SSE, so credentials never reach a client stream. Key
  // redaction mirrors src/recovery/backup.ts; string redaction reuses
  // redactSecrets. JSON stays valid (replacements are plain literals).
  const data = JSON.stringify({ ...event, payload: redactEventPayload(event.payload) });
  return [
    `id: ${event.id}`,
    `event: ${event.type}`,
    `data: ${data}`,
    "",
    "",
  ].join("\n");
}

function redactEventPayload(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactEventPayload);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      isSecretEventKey(key) ? "[REDACTED]" : redactEventPayload(item),
    ]));
  }
  return value;
}

function isSecretEventKey(key: string): boolean {
  return /(?:^|_)(?:key|token|secret|password|passwd|credential|credentials|apikey|authorization|cookie)$/i.test(key) || /^.*_API_KEY$/i.test(key);
}

function stateFromMissionStatus(status: string): ApiMissionRecord["state"] {
  if (status === "completed") return "COMPLETED";
  if (status === "failed") return "FAILED";
  if (status === "active") return "RUNNING";
  return "QUEUED";
}
