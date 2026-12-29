// FORGE cli — mission-board CLI (MODULES tier 6, unified product interface).
// Parity with Web UI and REST API.
// Commands:
//   providers [add|test|models|default|delete]
//   models [select]
//   credentials [add|test]
//   workspaces / workspace [create|open|switch|inspect]
//   missions / mission [create|inspect|resume|stop]
//   run "<intent>"
//   serve [port]
//   git [status|diff|commit]
//   grants <id>
//   proposals <id>
//   observations <id>
//   verification <id>
//   receipt <id>
//   health
//   doctor
//   config

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { FORGE_DIR, getLiveSession, clearSessionFile } from "./session.js";
import { ForgeApi, classifyMissionRecovery } from "../api/server.js";
import type { ModelFn, ModelRequest } from "../contracts/model.js";
import { ForgeMcpServer, type McpApiGateway } from "../mcp/server.js";
import { resolveModelFn, resolveRoutingModelFn, type ProviderDescriptor } from "../model-router/router.js";
import { verifyChain, decodeRecord, genesisHash } from "../codec/hashChain.js";
import { ConfigStore, maskKey, type ProviderConfig } from "../config/store.js";
import { testProviderConnection } from "../model-router/tester.js";
import { getGitStatus, getGitDiff, createGitCommit } from "../environments/git.js";
import { openMission, openMissionReadOnly, missionExists } from "../ledger/index.js";
import { Engine } from "../engine/engine.js";
import { createDefaultHarnessRegistry, harnessConfigFromEnv } from "../harness/index.js";
import { classifyTask } from "../workflows/classifier.js";
import { ModelCapabilityRegistry } from "../models/capability-registry.js";

async function apiCall(port: number, token: string, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = JSON.parse(await res.text());
  return { status: res.status, data };
}

function modelFnFromConfig(store: ConfigStore): ModelFn {
  const cfg = store.getConfig();
  const provider = store.getProvider(cfg.activeProviderId) ?? store.getProviders()[0];
  if (!provider) {
    throw new Error("No provider configured in FORGE");
  }
  const d: ProviderDescriptor = {
    id: provider.id,
    kind: provider.kind === "anthropic-messages" ? "anthropic-messages" : "openai-compatible",
    baseUrl: provider.baseUrl,
    apiKeyEnvVar: provider.apiKeyEnvVar,
    model: cfg.activeModelId || provider.model,
    contextWindow: 200_000,
  };
  // Resilience: a configured fallback model is only useful if the run path
  // actually routes to it. Same routing policy the API server applies.
  const fallbackModel = cfg.activeFallbackModelId;
  if (fallbackModel && fallbackModel !== d.model && cfg.settings.routingStrategy === "fallback") {
    const fbProvider = store.getProviders().find((p) => p.availableModels.includes(fallbackModel)) ?? provider;
    const fallback: ProviderDescriptor = {
      id: fbProvider.id,
      kind: fbProvider.kind === "anthropic-messages" ? "anthropic-messages" : "openai-compatible",
      baseUrl: fbProvider.baseUrl,
      apiKeyEnvVar: fbProvider.apiKeyEnvVar,
      model: fallbackModel,
      contextWindow: 200_000,
    };
    return resolveRoutingModelFn({ primary: d, fallback, strategy: "fallback" });
  }
  return resolveModelFn(d);
}

function buildCapabilityRegistry(store: ConfigStore): ModelCapabilityRegistry {
  const registry = new ModelCapabilityRegistry();
  for (const p of store.getProviders()) {
    for (const m of p.availableModels) {
      const local = /127\.0\.0\.1|localhost/.test(p.baseUrl);
      registry.register({
        id: `${p.id}/${m}`,
        provider: p.id,
        displayName: m,
        locality: local ? "local" : "cloud",
        capabilities: { toolCalling: "unknown", structuredOutput: "unknown", vision: false, reasoning: false },
        strengths: {},
        cost: {},
        latency: "unknown",
        availability: p.status === "healthy" ? "available" : "configured",
        provenance: "configured",
      });
    }
  }
  return registry;
}

export async function main(args: string[]): Promise<number> {
  const cmd = args[0];
  mkdirSync(FORGE_DIR, { recursive: true });
  const store = new ConfigStore(FORGE_DIR);
  const session = await getLiveSession();

  switch (cmd) {
    // ---------------------------------------------------------
    // PROVIDERS
    // ---------------------------------------------------------
    case "providers": {
      const sub = args[1];
      if (!sub || sub === "list") {
        const providers = store.getProviders();
        console.log(`\nFORGE Configured Providers (${providers.length}):\n`);
        console.log("ID".padEnd(16) + "TYPE".padEnd(20) + "STATUS".padEnd(14) + "MODELS".padEnd(8) + "ENDPOINT");
        console.log("─".repeat(80));
        for (const p of providers) {
          const isDef = p.isDefault ? " [DEFAULT]" : "";
          const status = p.status || (p.enabled ? "enabled" : "disabled");
          console.log(
            `${(p.id + isDef).padEnd(16)}${p.kind.padEnd(20)}${status.padEnd(14)}${String(p.availableModels.length).padEnd(8)}${p.baseUrl}`
          );
        }
        console.log();
        return 0;
      }
      if (sub === "add") {
        const [, , id, name, kind, baseUrl, apiKeyEnvVar] = args;
        if (!id || !name || !kind || !baseUrl) {
          console.error("usage: forge providers add <id> <name> <openai-compatible|anthropic-messages|nvidia-nim> <baseUrl> [apiKeyEnvVar]");
          return 2;
        }
        store.addOrUpdateProvider({
          id,
          name,
          kind: kind as any,
          baseUrl,
          apiKeyEnvVar: apiKeyEnvVar ?? `${id.toUpperCase().replace(/-/g, "_")}_API_KEY`,
          enabled: true,
          availableModels: [],
          model: "",
          isDefault: false,
        });
        console.log(`Provider '${id}' registered successfully.`);
        return 0;
      }
      if (sub === "test") {
        const id = args[2];
        if (!id) { console.error("usage: forge providers test <id>"); return 2; }
        const p = store.getProvider(id);
        if (!p) { console.error(`Provider '${id}' not found`); return 1; }
        console.log(`Testing connection to '${p.name}' (${p.baseUrl})...`);
        const res = await testProviderConnection(p);
        if (res.ok) {
          const count = res.modelsFound ? res.modelsFound.length : p.availableModels.length;
          console.log(`✓ Connection HEALTHY: ${count} models available, latency ${res.latencyMs}ms`);
          if (res.modelsFound && res.modelsFound.length > 0) {
            p.availableModels = res.modelsFound;
            if (!p.model && res.modelsFound[0]) p.model = res.modelsFound[0];
          }
          store.updateProviderStatus(p.id, "healthy", res.latencyMs);
        } else {
          console.log(`✗ Connection FAILED: ${res.error}`);
          store.updateProviderStatus(p.id, "error", res.latencyMs, res.error);
        }
        return res.ok ? 0 : 1;
      }
      if (sub === "models") {
        const id = args[2];
        if (!id) { console.error("usage: forge providers models <id>"); return 2; }
        const p = store.getProvider(id);
        if (!p) { console.error(`Provider '${id}' not found`); return 1; }
        console.log(`Available models for '${p.name}':`);
        for (const m of p.availableModels) {
          const isDef = m === p.model ? " (default)" : "";
          console.log(`  • ${m}${isDef}`);
        }
        return 0;
      }
      if (sub === "default") {
        const id = args[2];
        if (!id) { console.error("usage: forge providers default <id>"); return 2; }
        const ok = store.setDefaultProvider(id);
        console.log(ok ? `Default provider set to '${id}'` : `Provider '${id}' not found`);
        return ok ? 0 : 1;
      }
      if (sub === "refresh") {
        const id = args[2];
        if (!id) { console.error("usage: forge providers refresh <id>"); return 2; }
        const p = store.getProvider(id);
        if (!p) { console.error(`Provider '${id}' not found`); return 1; }
        console.log(`Refreshing models for '${p.name}' (${p.baseUrl})...`);
        const res = await testProviderConnection(p);
        if (res.ok && res.modelsFound && res.modelsFound.length > 0) {
          p.availableModels = res.modelsFound;
          if (!p.model && res.modelsFound[0]) p.model = res.modelsFound[0];
          store.updateProviderStatus(p.id, "healthy", res.latencyMs);
          console.log(`✓ Updated ${res.modelsFound.length} available models for '${id}'`);
        } else {
          console.log(`✗ Refresh failed or returned 0 models: ${res.error || "no models found"}`);
        }
        return res.ok ? 0 : 1;
      }
      if (sub === "delete") {
        const id = args[2];
        if (!id) { console.error("usage: forge providers delete <id>"); return 2; }
        const ok = store.deleteProvider(id);
        console.log(ok ? `Provider '${id}' removed` : `Provider '${id}' not found`);
        return ok ? 0 : 1;
      }
      console.error(`unknown providers subcommand: ${sub}`);
      return 2;
    }

    // ---------------------------------------------------------
    // MODELS
    // ---------------------------------------------------------
    case "models": {
      const sub = args[1];
      if (sub === "select") {
        const modelId = args[2];
        const providerId = args[3];
        const fallbackModelId = args[4];
        if (!modelId) { console.error("usage: forge models select <modelId> [providerId] [fallbackModelId]"); return 2; }
        const cfg = store.getConfig();
        const pId = providerId || cfg.activeProviderId;
        const ok = store.setActiveModel(pId, modelId, fallbackModelId);
        console.log(ok ? `Primary model selected: ${modelId} (${pId})${fallbackModelId ? ` [fallback: ${fallbackModelId}]` : ""}` : `Failed to select model: provider '${pId}' not found`);
        return ok ? 0 : 1;
      }
      const cfg = store.getConfig();
      if (sub === "registry") {
        const registry = buildCapabilityRegistry(store);
        const profiles = registry.list();
        console.log(`\nModel Capability Registry (${profiles.length} entries):\n`);
        console.log("MODEL".padEnd(44) + "LOCALITY".padEnd(10) + "AVAILABILITY".padEnd(14) + "PROVENANCE");
        console.log("─".repeat(90));
        for (const p of profiles) {
          console.log(`${p.id.padEnd(44)}${p.locality.padEnd(10)}${p.availability.padEnd(14)}${p.provenance}`);
        }
        console.log();
        return 0;
      }
      if (sub === "route") {
        const goal = args.slice(2).join(" ");
        if (!goal) { console.error('usage: forge models route "<goal>"'); return 2; }
        const classification = classifyTask(goal);
        const registry = buildCapabilityRegistry(store);
        const ranked = registry.select({ category: classification.category, preferLocal: false });
        console.log(`\nGoal classified as: ${classification.category} (${classification.complexity}, risk: ${classification.risk})`);
        console.log(`Suggested harnesses: ${classification.suggestedHarnesses.join(", ")}\n`);
        if (ranked.length === 0) {
          console.log("No configured model matches the requirements.\n");
          return 1;
        }
        console.log("Ranked models:");
        for (const sel of ranked.slice(0, 8)) {
          console.log(`  ${sel.profile.id.padEnd(44)} score ${String(sel.score).padEnd(5)} ${sel.reasons.join("; ")}`);
        }
        console.log();
        return 0;
      }
      console.log(`\nActive Model Selection:`);
      console.log(`  Primary:  ${cfg.activeModelId} (Provider: ${cfg.activeProviderId})`);
      console.log(`  Fallback: ${cfg.activeFallbackModelId || "none"}`);
      console.log(`  Strategy: ${cfg.settings.routingStrategy}\n`);
      console.log("Configured Models by Provider:");
      for (const p of store.getProviders()) {
        console.log(`\n  [${p.id}] ${p.name}:`);
        for (const m of p.availableModels) {
          const isSel = m === cfg.activeModelId ? " <-- ACTIVE" : "";
          console.log(`    - ${m}${isSel}`);
        }
      }
      console.log();
      return 0;
    }

    // ---------------------------------------------------------
    // CREDENTIALS
    // ---------------------------------------------------------
    case "credentials": {
      const sub = args[1];
      if (!sub || sub === "list") {
        const creds = store.getCredentials();
        console.log(`\nFORGE Managed Credentials (${creds.length}):\n`);
        console.log("ID".padEnd(20) + "NAME".padEnd(24) + "ENV VAR".padEnd(24) + "STATUS");
        console.log("─".repeat(80));
        for (const c of creds) {
          const isEnvSet = process.env[c.envVar] !== undefined;
          const status = c.maskedValue ? `Set (${c.maskedValue})` : (isEnvSet ? `Env (${c.envVar} present)` : `Missing (${c.envVar} unset)`);
          console.log(`${c.id.padEnd(20)}${c.name.padEnd(24)}${c.envVar.padEnd(24)}${status}`);
        }
        console.log();
        return 0;
      }
      if (sub === "add") {
        const [, , id, name, envVar, rawKey] = args;
        if (!id || !name || !envVar) {
          console.error("usage: forge credentials add <id> <name> <envVar> [rawKey]");
          return 2;
        }
        store.addCredential(envVar, rawKey, name);
        console.log(`Credential '${id}' saved.`);
        return 0;
      }
      if (sub === "test") {
        const id = args[2];
        if (!id) { console.error("usage: forge credentials test <id>"); return 2; }
        const cred = store.getCredentials().find((c) => c.id === id || c.envVar === id);
        const val = cred ? process.env[cred.envVar] : process.env[id];
        if (val) {
          console.log(`✓ Credential '${id}' resolved: ${maskKey(val)}`);
          return 0;
        } else {
          console.log(`✗ Credential '${id}' NOT found or unset`);
          return 1;
        }
      }
      if (sub === "rotate") {
        const id = args[2];
        const newVal = args[3];
        if (!id || !newVal) { console.error("usage: forge credentials rotate <id> <newKey>"); return 2; }
        const rotated = store.rotateCredential(id, newVal);
        if (rotated) {
          console.log(`✓ Credential '${id}' rotated. New masked value: ${rotated.maskedValue}`);
          return 0;
        } else {
          console.error(`✗ Credential '${id}' not found`);
          return 1;
        }
      }
      if (sub === "delete") {
        const id = args[2];
        if (!id) { console.error("usage: forge credentials delete <id>"); return 2; }
        const ok = store.deleteCredential(id);
        console.log(ok ? `✓ Credential '${id}' deleted` : `✗ Credential '${id}' not found`);
        return ok ? 0 : 1;
      }
      console.error(`unknown credentials subcommand: ${sub}`);
      return 2;
    }

    // ---------------------------------------------------------
    // WORKSPACES
    // ---------------------------------------------------------
    case "workspace":
    case "workspaces": {
      const sub = args[1];
      if (!sub || sub === "list") {
        const workspaces = store.getWorkspaces();
        const current = store.getCurrentWorkspace();
        console.log(`\nFORGE Workspaces (${workspaces.length}):\n`);
        console.log("ID".padEnd(16) + "NAME".padEnd(24) + "PATH");
        console.log("─".repeat(80));
        for (const w of workspaces) {
          const isCur = w.id === current.id ? " *" : "";
          console.log(`${(w.id + isCur).padEnd(16)}${w.name.padEnd(24)}${w.path}`);
        }
        console.log();
        return 0;
      }
      if (sub === "create" || sub === "add") {
        const [, , name, wpath] = args;
        if (!name || !wpath) { console.error("usage: forge workspace create <name> <path>"); return 2; }
        const ws = store.addWorkspace(name, wpath);
        console.log(`Workspace '${ws.id}' created for path: ${ws.path}`);
        return 0;
      }
      if (sub === "open" || sub === "switch") {
        const id = args[2];
        if (!id) { console.error("usage: forge workspace switch <id>"); return 2; }
        const ws = store.switchWorkspace(id);
        console.log(ws ? `Switched active workspace to '${ws.name}' (${ws.id})` : `Workspace '${id}' not found`);
        return ws ? 0 : 1;
      }
      if (sub === "inspect") {
        const current = store.getCurrentWorkspace();
        console.log(`Active Workspace: ${current.name} (${current.id})`);
        console.log(`Path: ${current.path}`);
        const status = await getGitStatus(current.path);
        console.log(`Git Repo: ${status.isRepo ? `Yes (branch: ${status.branch}, clean: ${status.clean})` : "No"}`);
        return 0;
      }
      if (sub === "delete") {
        const id = args[2];
        if (!id) { console.error("usage: forge workspaces delete <id>"); return 2; }
        const ok = store.deleteWorkspace(id);
        console.log(ok ? `✓ Workspace '${id}' deleted` : `✗ Cannot delete active or nonexistent workspace '${id}'`);
        return ok ? 0 : 1;
      }
      console.error(`unknown workspace subcommand: ${sub}`);
      return 2;
    }

    // ---------------------------------------------------------
    // RECOVERY (ADR-0008)
    // ---------------------------------------------------------
    case "recovery": {
      const sub = args[1] || "list";
      const dataDir = join(FORGE_DIR, "data");
      const missionsDir = join(dataDir, "missions");
      if (sub === "list") {
        if (!existsSync(missionsDir)) { console.log("no missions to recover"); return 0; }
        const ids = readdirSync(missionsDir);
        console.log(`\nFORGE Mission Recovery Status (${ids.length}):\n`);
        console.log("MISSION ID".padEnd(20) + "STATUS".padEnd(20) + "RESUMABLE".padEnd(12) + "RECORDS".padEnd(10) + "REASON");
        console.log("─".repeat(90));
        for (const id of ids) {
          const rec = classifyMissionRecovery(dataDir, id);
          if (!rec) continue;
          console.log(`${rec.missionId.padEnd(20)}${rec.status.padEnd(20)}${String(rec.resumable).padEnd(12)}${String(rec.recordCount).padEnd(10)}${rec.reason}`);
        }
        console.log();
        return 0;
      }
      if (sub === "inspect") {
        const id = args[2];
        if (!id) { console.error("usage: forge recovery inspect <missionId>"); return 2; }
        const rec = classifyMissionRecovery(dataDir, id);
        if (!rec) { console.error(`Mission '${id}' not found`); return 1; }
        console.log(JSON.stringify(rec, null, 2));
        return 0;
      }
      if (sub === "resume") {
        const id = args[2];
        if (!id) { console.error("usage: forge recovery resume <missionId>"); return 2; }
        if (session) {
          const { status, data } = await apiCall(session.port, session.token, "POST", `/recovery/${id}/resume`);
          console.log(`Resume result (${status}):`, JSON.stringify(data, null, 2));
          return status === 200 ? 0 : 1;
        } else {
          const modelFn = modelFnFromConfig(store);
          const cur = store.getCurrentWorkspace().path;
          const eng = new Engine({ dataDir, workspaceRoot: cur, modelFn, escalationTimeoutMs: 300_000 });
          const h = eng.openHandle(id);
          try {
            const outcome = await eng.resume(h);
            console.log(`✓ Mission '${id}' resumed cleanly. Closure: ${outcome.closure}`);
            return outcome.closure === "verified" ? 0 : 1;
          } finally {
            h.store.close();
          }
        }
      }
      if (sub === "abort") {
        const id = args[2];
        if (!id) { console.error("usage: forge recovery abort <missionId>"); return 2; }
        if (session) {
          const { status, data } = await apiCall(session.port, session.token, "POST", `/recovery/${id}/abort`);
          console.log(`Abort result (${status}):`, JSON.stringify(data, null, 2));
          return status === 200 ? 0 : 1;
        } else {
          const s = openMission({ dataDir, missionId: id });
          const isClosed = s.read().some((r) => r.kind === "mission.closed");
          if (isClosed) {
            s.close();
            console.log(`Mission '${id}' is already closed.`);
            return 0;
          }
          const prevRec = s.ledger.current();
          s.append({
            kind: "mission.closed",
            author: "runtime",
            ts: new Date().toISOString(),
            body: {
              closure: "blocked",
              receipt: {
                closure: "blocked",
                weakestTier: "none",
                criteria: [],
                authorityManifest: [],
                changeManifest: [],
                costs: { tokensIn: 0, tokensOut: 0, wallClockMs: 0 },
                chainTip: prevRec ? prevRec.hash : genesisHash(),
              },
            },
          });
          s.close();
          console.log(`✓ Mission '${id}' aborted and cleanly closed.`);
          return 0;
        }
      }
      console.error("usage: forge recovery [list|inspect <id>|resume <id>|abort <id>]");
      return 2;
    }

    // ---------------------------------------------------------
    // GIT
    // ---------------------------------------------------------
    case "git": {
      const sub = args[1];
      const cur = store.getCurrentWorkspace().path;
      if (sub === "status") {
        const st = await getGitStatus(cur);
        if (!st.isRepo) { console.log("Not a git repository"); return 1; }
        console.log(`Branch: ${st.branch} (${st.clean ? "clean" : "modified"})`);
        if (st.modified.length > 0) console.log(`Modified:\n  ${st.modified.join("\n  ")}`);
        if (st.untracked.length > 0) console.log(`Untracked:\n  ${st.untracked.join("\n  ")}`);
        return 0;
      }
      if (sub === "diff") {
        const d = await getGitDiff(cur);
        console.log(d.diff || "No changes.");
        return 0;
      }
      if (sub === "commit") {
        const msg = args[2];
        if (!msg) { console.error('usage: forge git commit "<message>"'); return 2; }
        const res = await createGitCommit(cur, msg);
        if (res.ok) {
          console.log(`Committed: ${res.commitHash} ${msg}`);
          return 0;
        } else {
          console.error(`Commit failed: ${res.error}`);
          return 1;
        }
      }
      console.error("usage: forge git [status|diff|commit <msg>]");
      return 2;
    }

    // ---------------------------------------------------------
    // HEALTH
    // ---------------------------------------------------------
    case "health": {
      console.log(`\nFORGE System & Provider Health Diagnostics\n`);
      for (const p of store.getProviders()) {
        const res = await testProviderConnection(p);
        const status = res.ok ? "HEALTHY" : "FAILED";
        console.log(`Provider: ${p.name.padEnd(20)} [${status}] (${res.latencyMs}ms)`);
        if (!res.ok) console.log(`  Error: ${res.error}`);
      }
      console.log();
      return 0;
    }

    // ---------------------------------------------------------
    // RUN / MISSIONS
    // ---------------------------------------------------------
    case "run": {
      const intent = args.slice(1).join(" ").trim();
      if (!intent) { console.error('usage: forge run "Fix the failing checkout test"'); return 2; }
      const modelFn = modelFnFromConfig(store);
      const api = new ForgeApi({ dataDir: join(FORGE_DIR, "data"), workspaceRoot: process.cwd(), modelFn, escalationTimeoutMs: 300_000 });
      await api.listen();
      console.log(`forge: mission board http://127.0.0.1:${api.port} (token in ${join(FORGE_DIR, "session.json")})`);
      writeFileSync(join(FORGE_DIR, "session.json"), JSON.stringify({ port: api.port, token: api.token, pid: process.pid }));
      const { data } = await apiCall(api.port, api.token, "POST", "/missions", { intent });
      const missionId = (data as { missionId: string }).missionId;
      console.log(`mission: ${missionId}`);
      console.log(`watch: forge inspect ${missionId}   (or open the mission board)`);
      const deadline = Date.now() + 30 * 60_000;
      const seenEscalations = new Set<string>();
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        const { data: status } = await apiCall(api.port, api.token, "GET", `/missions/${missionId}`);
        const st = (status as { status?: string }).status;
        if (st === "closed") {
          const { data: receipt } = await apiCall(api.port, api.token, "GET", `/missions/${missionId}/receipt`);
          console.log(JSON.stringify(receipt, null, 2));
          await api.close();
          clearSessionFile();
          const closure = (receipt as { closure?: string }).closure;
          console.log(`mission ${missionId}: ${closure}`);
          return closure === "verified" ? 0 : 1;
        }
        const { data: esc } = await apiCall(api.port, api.token, "GET", `/missions/${missionId}/escalations`);
        const pending = (esc as { pending?: Array<{ requestId: string; capability: string; rationale: string }> }).pending ?? [];
        for (const p of pending) {
          if (!seenEscalations.has(p.requestId)) {
            seenEscalations.add(p.requestId);
            console.log(`\nESCALATION ${p.requestId}: ${p.capability} — ${p.rationale}`);
            console.log(`approve: forge approve ${missionId} ${p.requestId}`);
          }
        }
      }
      await api.close();
      clearSessionFile();
      return 1;
    }

    case "missions":
    case "mission": {
      const sub = args[1];
      if (sub === "create") {
        const intent = args[2];
        if (!intent) { console.error('usage: forge mission create "<intent>"'); return 2; }
        if (session) {
          const { data } = await apiCall(session.port, session.token, "POST", "/missions", { intent });
          console.log(`Mission created: ${(data as any).missionId}`);
          return 0;
        } else {
          console.error("FORGE daemon is not running. Use 'forge run' or start 'forge serve'");
          return 1;
        }
      }
      if (sub === "stop") {
        const id = args[2];
        if (!id) { console.error("usage: forge mission stop <id>"); return 2; }
        if (session) {
          const { status, data } = await apiCall(session.port, session.token, "POST", `/missions/${id}/stop`);
          console.log(`Mission stopped:`, JSON.stringify(data));
          return status === 200 ? 0 : 1;
        } else {
          const s = openMission({ dataDir: join(FORGE_DIR, "data"), missionId: id });
          const isClosed = s.read().some((r) => r.kind === "mission.closed");
          if (isClosed) {
            s.close();
            console.log(`Mission '${id}' is already closed.`);
            return 0;
          }
          const prevRec = s.ledger.current();
          s.append({
            kind: "mission.closed",
            author: "runtime",
            ts: new Date().toISOString(),
            body: {
              closure: "blocked",
              receipt: {
                closure: "blocked",
                weakestTier: "none",
                criteria: [],
                authorityManifest: [],
                changeManifest: [],
                costs: { tokensIn: 0, tokensOut: 0, wallClockMs: 0 },
                chainTip: prevRec ? prevRec.hash : genesisHash(),
              },
            },
          });
          s.close();
          console.log(`✓ Mission '${id}' stopped.`);
          return 0;
        }
      }
      const dir = join(FORGE_DIR, "data", "missions");
      if (!existsSync(dir)) { console.log("no missions"); return 0; }
      for (const id of readdirSync(dir)) {
        const journal = join(dir, id, "journal.jsonl");
        if (!existsSync(journal)) continue;
        const lines = readFileSync(journal, "utf8").trim().split("\n");
        const first = JSON.parse(lines[0]!) as { body: { intent?: string } };
        const last = JSON.parse(lines[lines.length - 1]!) as { kind: string; body: { closure?: string } };
        const closed = last.kind === "mission.closed" ? ` closed:${last.body['closure']}` : " running";
        console.log(`${id}  ${closed}  ${(first.body.intent ?? "").slice(0, 60)}`);
      }
      return 0;
    }

    case "inspect": {
      const id = args[1];
      if (!id) { console.error("usage: forge inspect <mission>"); return 2; }
      const journal = join(FORGE_DIR, "data", "missions", id, "journal.jsonl");
      if (!existsSync(journal)) { console.error("no such mission"); return 1; }
      const lines = readFileSync(journal, "utf8").trim().split("\n");
      console.log(`mission ${id} — ${lines.length} records`);
      const kinds = new Map<string, number>();
      for (const l of lines) {
        const r = JSON.parse(l) as { kind: string };
        kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
      }
      for (const [k, n] of kinds) console.log(`  ${k}: ${n}`);
      return 0;
    }

    case "log": {
      const id = args[1];
      if (!id) { console.error("usage: forge log <mission>"); return 2; }
      const journal = join(FORGE_DIR, "data", "missions", id, "journal.jsonl");
      if (!existsSync(journal)) { console.error("no such mission"); return 1; }
      for (const l of readFileSync(journal, "utf8").trim().split("\n")) {
        const r = JSON.parse(l) as { kind: string; body: Record<string, unknown> };
        if (r.kind === "observation.shell") console.log(`ran ${(r.body['argv'] as string[]).join(" ")} → exit ${r.body['exit']}`);
        else if (r.kind === "observation.fs") console.log(`fs ${r.body['op']} ${r.body['path']}`);
        else if (r.kind === "verdict.recorded") console.log(`criterion → ${r.body['result']} (${r.body['tier']})`);
        else if (r.kind === "claim.asserted") console.log(`claim: ${r.body['statement']}`);
        else if (r.kind === "claim.rejected") console.log(`claim REJECTED (${r.body['reason']})`);
        else if (r.kind === "mission.closed") console.log(`closed: ${r.body['closure']}`);
        else console.log(r.kind);
      }
      return 0;
    }

    case "grants": {
      const id = args[1];
      if (!id) { console.error("usage: forge grants <mission>"); return 2; }
      const journal = join(FORGE_DIR, "data", "missions", id, "journal.jsonl");
      if (!existsSync(journal)) { console.error("no such mission"); return 1; }
      console.log(`\nGrants & Authority for Mission ${id}:`);
      for (const l of readFileSync(journal, "utf8").trim().split("\n")) {
        const r = JSON.parse(l) as { kind: string; body: any };
        if (r.kind === "grant.minted") console.log(`  • [MINTED] capability: ${r.body.capability}, scope: ${JSON.stringify(r.body.scope)}`);
        else if (r.kind === "grant.revoked") console.log(`  • [REVOKED] grantId: ${r.body.grantId}`);
        else if (r.kind === "escalation.requested") console.log(`  • [ESCALATION] req: ${r.body.requestId}, capability: ${r.body.capability}, reason: ${r.body.rationale}`);
      }
      console.log();
      return 0;
    }

    case "proposals": {
      const id = args[1];
      if (!id) { console.error("usage: forge proposals <mission>"); return 2; }
      const journal = join(FORGE_DIR, "data", "missions", id, "journal.jsonl");
      if (!existsSync(journal)) { console.error("no such mission"); return 1; }
      console.log(`\nProposals for Mission ${id}:`);
      for (const l of readFileSync(journal, "utf8").trim().split("\n")) {
        const r = JSON.parse(l) as { kind: string; body: any };
        if (r.kind.startsWith("proposal.")) console.log(`  • ${r.kind}: ${JSON.stringify(r.body)}`);
      }
      console.log();
      return 0;
    }

    case "observations": {
      const id = args[1];
      if (!id) { console.error("usage: forge observations <mission>"); return 2; }
      const journal = join(FORGE_DIR, "data", "missions", id, "journal.jsonl");
      if (!existsSync(journal)) { console.error("no such mission"); return 1; }
      console.log(`\nRuntime Observations for Mission ${id}:`);
      for (const l of readFileSync(journal, "utf8").trim().split("\n")) {
        const r = JSON.parse(l) as { kind: string; body: any };
        if (r.kind.startsWith("observation.")) console.log(`  • [${r.kind}] ${JSON.stringify(r.body)}`);
      }
      console.log();
      return 0;
    }

    case "verification": {
      const id = args[1];
      if (!id) { console.error("usage: forge verification <mission>"); return 2; }
      const journal = join(FORGE_DIR, "data", "missions", id, "journal.jsonl");
      if (!existsSync(journal)) { console.error("no such mission"); return 1; }
      console.log(`\nVerification Criteria & Verdicts for Mission ${id}:`);
      for (const l of readFileSync(journal, "utf8").trim().split("\n")) {
        const r = JSON.parse(l) as { kind: string; body: any };
        if (r.kind === "verdict.recorded") {
          console.log(`  • Result: ${r.body.result} | Tier: ${r.body.tier} | Criterion: ${r.body.criterionId}`);
        } else if (r.kind === "claim.asserted") {
          console.log(`  • Claim: "${r.body.statement}" (Observation: ${r.body.observationId})`);
        }
      }
      console.log();
      return 0;
    }

    case "receipt":
    case "receipts": {
      const verifyFlag = args.includes("--verify");
      const id = args.find((a, i) => i > 0 && a !== "--verify");
      if (!id) { console.error("usage: forge receipt <mission> [--verify]"); return 2; }
      const journal = join(FORGE_DIR, "data", "missions", id, "journal.jsonl");
      if (!existsSync(journal)) { console.error("no such mission"); return 1; }
      const lines = readFileSync(journal, "utf8").trim().split("\n").filter(Boolean);
      const decoded: any[] = [];
      for (let i = 0; i < lines.length; i++) {
        const d = decodeRecord(lines[i]!);
        if (d.ok) decoded.push(d.record);
      }
      const v = verifyChain(decoded);
      const last = JSON.parse(lines[lines.length - 1]!) as { kind: string; body: unknown };
      if (verifyFlag) {
        console.log(`\n=== FORGE CRYPTOGRAPHIC RECEIPT ===\n`);
        console.log(JSON.stringify(last.body, null, 2));
        console.log(`\nHash Chain Integrity: ${v.ok ? `VALID (All ${decoded.length} records verified)` : `FAILED (${(v as any).reason})`}\n`);
      } else {
        console.log(JSON.stringify(last.body, null, 2));
      }
      return v.ok ? 0 : 1;
    }

    case "approve": {
      if (!session) { console.error("no running forge session"); return 1; }
      const missionId = args[1];
      const requestId = args[2];
      if (!missionId || !requestId) { console.error("usage: forge approve <mission> <requestId>"); return 2; }
      const { status } = await apiCall(session.port, session.token, "POST", `/missions/${missionId}/escalations/${requestId}`, { decision: "extend" });
      console.log(status === 200 ? "approved" : "failed");
      return status === 200 ? 0 : 1;
    }

    case "harness": {
      const sub = args[1];
      const registry = createDefaultHarnessRegistry(harnessConfigFromEnv());
      if (!sub || sub === "list") {
        console.log("\nHarness adapters:\n");
        for (const s of registry.list()) {
          const caps = Object.entries(s.capabilities).filter(([, v]) => v === true).map(([k]) => k).join(", ");
          console.log(`  ${s.id.padEnd(14)} ${caps}`);
        }
        console.log();
        return 0;
      }
      if (sub === "probe") {
        const id = args[2];
        const probes = id ? [await registry.probe(id)] : await registry.probeAll();
        let allAvailable = true;
        for (const p of probes) {
          allAvailable &&= p.available;
          console.log(`${p.available ? "OK  " : "NO  "} ${p.harnessId.padEnd(14)} ${(p.version ?? "-").padEnd(12)} ${p.detail} (${p.latencyMs}ms)`);
        }
        return allAvailable ? 0 : 1;
      }
      if (sub === "run") {
        const id = args[2];
        if (!id) { console.error('usage: forge harness run <id> "<prompt>" [--workspace <dir>] [--model <m>] [--provider <p>] [--timeout <ms>]  (read-only is enforced; write-capable options are refused)'); return 2; }
        const rest = args.slice(3);
        const flags = new Map<string, string | true>();
        const words: string[] = [];
        const allowedValueFlags = new Set(["workspace", "model", "provider", "timeout"]);
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]!;
          if (a === "--read-only") {
            // Accepted as a no-op: harness runs are always read-only.
            continue;
          }
          if (a.startsWith("--")) {
            const name = a.slice(2);
            if (!allowedValueFlags.has(name)) {
              console.error(`harness run: option --${name} is not supported; write-capable or unknown options are refused and harness runs are read-only`);
              return 2;
            }
            flags.set(name, rest[++i] ?? "");
          } else words.push(a);
        }
        const prompt = words.join(" ");
        if (!prompt) { console.error("harness run requires a prompt"); return 2; }
        const result = await registry.execute(id, {
          prompt,
          workspace: String(flags.get("workspace") ?? process.cwd()),
          ...(flags.get("model") ? { model: String(flags.get("model")) } : {}),
          ...(flags.get("provider") ? { provider: String(flags.get("provider")) } : {}),
          timeoutMs: Number(flags.get("timeout") ?? 600_000),
          maxOutputBytes: 4 * 1024 * 1024,
          // Not configurable: only mechanically enforced read-only delegation.
          readOnly: true,
          metadata: {},
        });
        console.log(`\nharness:  ${result.harnessId}`);
        console.log(`status:   ${result.status}`);
        console.log(`exit:     ${result.exitCode}`);
        console.log(`duration: ${result.durationMs}ms`);
        console.log(`session:  ${result.sessionId ?? "-"}`);
console.log(`artifacts: ${result.artifacts.map((a: { path: string }) => a.path).join(", ")}`);
        if (result.output) console.log(`\n${result.output}`);
        if (result.errors.length) {
          console.error("\nerrors:");
          for (const e of result.errors) console.error(`  - ${e}`);
        }
        if (Object.keys(result.usage).length) console.log(`\nusage: ${JSON.stringify(result.usage)}`);
        return result.status === "succeeded" ? 0 : 1;
      }
      console.error('usage: forge harness [list|probe [id]|run <id> "<prompt>" [--workspace <dir>] [--model <m>] [--provider <p>] [--timeout <ms>]]  (harness run is read-only; write-capable options are refused)');
      return 2;
    }

    case "classify": {
      const goal = args.slice(1).join(" ");
      if (!goal) { console.error('usage: forge classify "<goal>"'); return 2; }
      console.log(JSON.stringify(classifyTask(goal), null, 2));
      return 0;
    }

    case "serve": {
      const port = parseInt(args[1] ?? "3000", 10) || 3000;
      const modelFn = modelFnFromConfig(store);
      const host = process.env["FORGE_HOST"] ?? "127.0.0.1";
      const allowedOrigins = (process.env["FORGE_ALLOWED_ORIGINS"] ?? "").split(",").map((origin) => origin.trim()).filter(Boolean);
      const api = new ForgeApi({ dataDir: join(FORGE_DIR, "data"), workspaceRoot: process.cwd(), modelFn, configStore: store, escalationTimeoutMs: 300_000, port, host, allowedOrigins, operatorToken: process.env["FORGE_OPERATOR_TOKEN"] });
      await api.listen();
      writeFileSync(join(FORGE_DIR, "session.json"), JSON.stringify({ port: api.port, token: api.operatorToken, operator: true, pid: process.pid }));
      console.log(`\n========================================`);
      console.log(`  FORGE AI Engineering Control Plane`);
      console.log(`========================================`);
      console.log(`\n  Web UI:    http://127.0.0.1:${api.port}`);
      console.log(`  Operator token: ${api.operatorToken}`);
      console.log(`  Connect:   Paste this token into the web console (kept in page memory only).`);
      console.log(`  Workspace: ${process.cwd()}`);
      console.log(`  Data dir:  ${join(FORGE_DIR, "data")}`);
      console.log(`\nPress Ctrl+C to stop.\n`);
      // RR-06: the session file carries the bearer token — it must not outlive
      // the server process. Clean up the file and the listener on exit.
      const shutdown = async () => {
        clearSessionFile();
        try { await api.close(); } catch { /* already closed */ }
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      return new Promise(() => {}); // keep alive
    }

    case "mcp": {
      const sub = args[1];
      if (sub !== "serve") { console.error("usage: forge mcp serve"); return 2; }
      return mcpServe(store);
    }

    case "config": {
      console.log(JSON.stringify(store.getConfig(), null, 2));
      return 0;
    }

    case "doctor": {
      let ok = true;
      const journalRoot = join(FORGE_DIR, "data", "missions");
      if (existsSync(journalRoot)) {
        for (const id of readdirSync(journalRoot)) {
          const journal = join(journalRoot, id, "journal.jsonl");
          if (!existsSync(journal)) continue;
          const lines = readFileSync(journal, "utf8").trim().split("\n").filter(Boolean);
          const decoded: any[] = [];
          for (let i = 0; i < lines.length; i++) {
            const d = decodeRecord(lines[i]!);
            if (!d.ok) {
              console.error(`${id}: line ${i + 1} decode error: ${d.reason}`);
              ok = false;
              break;
            }
            decoded.push(d.record);
          }
          if (decoded.length === lines.length) {
            const v = verifyChain(decoded);
            if (!v.ok) {
              console.error(`${id}: chain broken at seq ${(v as any).at} (${(v as any).reason})`);
              ok = false;
            }
          }
        }
      }
      const providers = store.getProviders();
      console.log(`Checking ${providers.length} configured providers:`);
      for (const p of providers) {
        const res = await testProviderConnection(p);
        console.log(`  • ${p.name}: ${res.ok ? "OK" : `FAIL (${res.error})`}`);
        if (!res.ok && p.enabled) ok = false;
      }
      console.log(ok ? "\ndoctor: ALL CHECKS PASSED" : "\ndoctor: ISSUES FOUND");
      return ok ? 0 : 1;
    }

    default:
      console.log(`FORGE — AI Engineering Operating Environment (v1.1)

usage: forge <command> [subcommand]

Commands:
  providers [add|test|refresh|models|default|delete] Provider management & diagnostics
  models [select <model> [provider] [fallback]]      Model registry & routing selection
  harness [list|probe [id]|run <id> "<prompt>"]      Harness adapters (OpenCode, Pi, local endpoint)
  classify "<goal>"                                  Classify a goal: category, risk, harness hints
  credentials [add|test|rotate|delete]               API credentials & secret manager
  workspaces [create|open|inspect|delete]            Workspace / project management
  recovery [list|inspect|resume|abort]               Mission recovery & ADR-0008 post-effect handling
  git [status|diff|commit]                           Git inspection & commit actions
  missions [create|stop]                             List or manage existing missions
  run "<intent>"                                     Launch governed mission run
  serve [port]                                       Start Control Plane Web UI (default: 3000)
  mcp serve                                          Start MCP tool server on stdio (for external agents)
  grants <missionId>                                 Inspect authority & grants
  proposals <missionId>                              Inspect proposals
  observations <missionId>                           Inspect runtime observations
  verification <missionId>                           Inspect verification criteria & claims
  receipt <missionId> [--verify]                     Inspect cryptographic receipt & verify hash chain
  health                                             Live provider connectivity diagnostics
  doctor                                             Self-test journals, providers & configuration`);
      return cmd === undefined ? 0 : 2;
  }
}

import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// MCP SERVER (Phase 1, platform-parity): `forge mcp serve`
//
// Runs an in-process ForgeApi on loopback (security-audited, token-gated)
// and exposes it to external agents (Claude Code, VS Code, ...) as an MCP
// tool server over stdio. The protocol engine lives in src/mcp/server.ts
// (pure: no effect seams); THIS module owns the effect seams (the loopback
// API + fetch). Governance boundary: the tool surface can observe, steer,
// and stop missions through the same governed API the web console uses —
// but it can NEVER resolve an escalation (approvals stay human-operated).
// ---------------------------------------------------------------------------

function lazyModelFnFromConfig(store: ConfigStore): ModelFn {
  // Resolve the configured provider at first model call, not at boot:
  // `forge mcp serve` must start (and serve inspection) even with an empty
  // config. An unconfigured provider then fails the mission start cleanly
  // instead of the whole server.
  let resolved: ModelFn | null = null;
  return {
    complete(req: ModelRequest) {
      if (!resolved) resolved = modelFnFromConfig(store);
      return resolved.complete(req);
    },
  };
}

function expectApiOk(r: { status: number; data: unknown }): any {
  if (r.status >= 400) {
    const msg = typeof r.data === "object" && r.data !== null && "error" in (r.data as object)
      ? String((r.data as { error: unknown }).error)
      : `API ${r.status}`;
    throw new Error(msg);
  }
  return r.data;
}

async function mcpServe(store: ConfigStore): Promise<number> {
  const api = new ForgeApi({
    dataDir: join(FORGE_DIR, "data"),
    workspaceRoot: process.cwd(),
    modelFn: lazyModelFnFromConfig(store),
    configStore: store,
    escalationTimeoutMs: 300_000,
  });
  await api.listen();
  const { port, token } = api;

  const gw: McpApiGateway = {
    health: async (signal) => expectApiOk(await apiCall(port, token, "GET", "/health", undefined, signal)),
    listMissions: async (signal) => expectApiOk(await apiCall(port, token, "GET", "/missions", undefined, signal)),
    createMission: async (a, signal) => {
      if (a.authorityLevel && a.authorityLevel !== "read-only" && a.authorityLevel !== "safe-dev") {
        throw new Error("MCP mission start cannot select broad/custom authority; choose read-only or safe-dev and use a human-operated surface for wider scope");
      }
      // Fail fast with a clean tool error when the provider the runtime will
      // resolve is not usable (no key env var set, and not a loopback base
      // URL): otherwise the mission opens (201) and only fails
      // asynchronously at the first model call.
      const cfg = store.getConfig();
      const providers = store.getProviders();
      const active = store.getProvider(cfg.activeProviderId) ?? providers[0];
      const usable = (p: ProviderConfig): boolean =>
        Boolean(process.env[p.apiKeyEnvVar]) ||
        p.baseUrl.includes("localhost") ||
        p.baseUrl.includes("127.0.0.1");
      if (!active || !usable(active)) {
        throw new Error(
          `provider "${active?.name ?? "none"}" is not usable — set its API key env var (${active?.apiKeyEnvVar ?? "N/A"}) or add a provider (run: forge providers add <id> <name> <kind> <baseUrl> [apiKeyEnvVar])`,
        );
      }
      return expectApiOk(await apiCall(port, token, "POST", "/missions", a, signal));
    },
    missionStatus: async (id, signal) => {
      const path = `/missions/${encodeURIComponent(id)}`;
      const [st, esc] = await Promise.all([
        apiCall(port, token, "GET", path, undefined, signal),
        apiCall(port, token, "GET", `${path}/escalations`, undefined, signal),
      ]);
      return {
        ...(expectApiOk(st) as object),
        pendingEscalations: (expectApiOk(esc) as { pending?: unknown }).pending ?? [],
      };
    },
    missionRecords: async (id, signal) => expectApiOk(await apiCall(port, token, "GET", `/missions/${encodeURIComponent(id)}/records`, undefined, signal)),
    sendDirective: async (id, content, signal) => expectApiOk(await apiCall(port, token, "POST", `/missions/${encodeURIComponent(id)}/directive`, { content }, signal)),
    stopMission: async (id, signal) => {
      const r = await apiCall(port, token, "POST", `/missions/${encodeURIComponent(id)}/stop`, undefined, signal);
      if (r.status === 409) {
        // stop is idempotent from the agent's perspective
        return { alreadyClosed: true };
      }
      return expectApiOk(r);
    },
    listEscalations: async (id, signal) => expectApiOk(await apiCall(port, token, "GET", `/missions/${encodeURIComponent(id)}/escalations`, undefined, signal)),
    getReceipt: async (id, signal) => {
      const path = `/missions/${encodeURIComponent(id)}`;
      const [rc, vf] = await Promise.all([
        apiCall(port, token, "GET", `${path}/receipt`, undefined, signal),
        apiCall(port, token, "POST", `${path}/receipt/verify`, undefined, signal),
      ]);
      if (rc.status >= 400) throw new Error(String((rc.data as { error?: unknown })?.error ?? `no receipt (${rc.status})`));
      const v = expectApiOk(vf) as { verified?: boolean; chainTip?: unknown; recordsVerified?: number; receiptClosure?: string | null };
      return {
        receipt: rc.data,
        verified: Boolean(v.verified),
        chainTip: v.chainTip ?? null,
        recordsVerified: v.recordsVerified ?? null,
        closure: v.receiptClosure ?? null,
      };
    },
  };

  const server = new ForgeMcpServer({ gateway: gw, serverInfo: { name: "forge", version: "0.0.1" } });
  server.start();
  process.stderr.write(`forge mcp serve: MCP server on stdio; loopback API 127.0.0.1:${port}; workspace ${process.cwd()}\n`);

  // EOF on stdin (client disconnected) = clean shutdown.
  await new Promise<void>((resolve) => {
    process.stdin.on("end", () => resolve());
    process.stdin.on("close", () => resolve());
    process.stdin.resume();
  });
  try { server.close(); } catch { /* already closed */ }
  try { await api.close(); } catch { /* already closed */ }
  return 0;
}

const isMainModule = process.argv[1] && (
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)) ||
  process.argv[1].endsWith("cli.ts") ||
  process.argv[1].endsWith("cli.js") ||
  process.argv[1].endsWith("cli")
);

if (isMainModule) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error(String(e));
    process.exit(1);
  });
}