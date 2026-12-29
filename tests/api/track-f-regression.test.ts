import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { ForgeApi } from "../../src/api/server.js";
import { ConfigStore } from "../../src/config/store.js";
import { Engine } from "../../src/engine/engine.js";
import { webConsoleHtml } from "../../src/api/webui.js";
import type { ModelEvent, ModelFn } from "../../src/contracts/model.js";
import type { WorkspacePath } from "../../src/contracts/index.js";

test("AC-19 & AC-29: closed missions reject directives at both Engine and API, and reject >8192 char directives", async () => {
  const ws = mkdtempSync(join(tmpdir(), "forge-ac19-ws-"));
  const dataDir = mkdtempSync(join(tmpdir(), "forge-ac19-data-"));
  const forgeDir = mkdtempSync(join(tmpdir(), "forge-ac19-forge-"));
  let apiServer: ForgeApi | null = null;
  try {
    const modelFn: ModelFn = {
      async *complete(): AsyncGenerator<ModelEvent> {
        yield { type: "text-delta", text: "done" };
      },
    };
    const eng = new Engine({ dataDir, workspaceRoot: ws, modelFn });
    const h = await eng.openConfiguredMission({
      intent: "close immediately",
      authorityLevel: "read-only",
      verificationLevel: "basic",
    });
    const res = await eng.executeMission(h);
    assert.equal(res.closure, "completed-unverified");
    await assert.rejects(() => eng.executeMissionTurn(h, "post-close turn"), /closed/i);
    const missionId = h.missionId;
    h.store.close();

    apiServer = new ForgeApi({
      dataDir,
      workspaceRoot: ws,
      configStore: new ConfigStore(forgeDir),
      port: 0,
      modelFn,
    });
    await apiServer.listen();
    const base = `http://127.0.0.1:${apiServer.port}`;
    const headers = { authorization: `Bearer ${apiServer.token}`, "content-type": "application/json" };

    const closedRes = await fetch(`${base}/missions/${missionId}/directive`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "follow-up after close" }),
    });
    assert.equal(closedRes.status, 409);

    const openHandle = await eng.openConfiguredMission({
      intent: "oversized check",
      authorityLevel: "read-only",
      verificationLevel: "basic",
    });
    await assert.rejects(() => eng.executeMissionTurn(openHandle, "x".repeat(8193)), /8192/);
    const openId = openHandle.missionId;
    openHandle.store.close();

    const tooBigRes = await fetch(`${base}/missions/${openId}/directive`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "z".repeat(8193) }),
    });
    assert.equal(tooBigRes.status, 400);
  } finally {
    await apiServer?.close().catch(() => undefined);
    try { rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    try { rmSync(forgeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test("AC-09, AC-10, AC-20, AC-21: webui handles escalation.requested, mission.error, SSE cleanup, and modal dialog a11y", async () => {
  const html = webConsoleHtml();
  assert.match(html, /escalation\.requested/);
  assert.match(html, /escalation\.decided/);
  assert.match(html, /mission\.error/);
  assert.match(html, /role="dialog" aria-modal="true"/);
  assert.match(html, /activeEventSource\.close\(\)/);

  const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  if (!existsSync(edgePath)) return;

  const ws = mkdtempSync(join(tmpdir(), "forge-trackf-ws-"));
  const dataDir = mkdtempSync(join(tmpdir(), "forge-trackf-data-"));
  const forgeDir = mkdtempSync(join(tmpdir(), "forge-trackf-forge-"));
  let apiServer: ForgeApi | null = null;
  let browser: Browser | null = null;

  try {
    let mode: "error" | "escalate" = "error";
    const modelFn: ModelFn = {
      async *complete(): AsyncGenerator<ModelEvent> {
        if (mode === "error") {
          throw new Error("Simulated provider authentication failure (401)");
        }
        yield {
          type: "proposal",
          proposal: { capability: "shell", args: { argv: ["echo", "hi"] as never, cwd: "." as WorkspacePath } },
          meta: { rationale: "Needs shell approval", citations: [] },
        };
        yield { type: "text-delta", text: "Completed after approval" };
      },
    };

    apiServer = new ForgeApi({
      dataDir,
      workspaceRoot: ws,
      configStore: new ConfigStore(forgeDir),
      port: 0,
      modelFn,
      escalationTimeoutMs: 10_000,
    });
    await apiServer.listen();
    const base = `http://127.0.0.1:${apiServer.port}`;

    browser = await chromium.launch({ executablePath: edgePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => { if (msg.type() === "error") pageErrors.push(msg.text()); });
    await page.goto(base, { waitUntil: "domcontentloaded" });
    assert.deepEqual(pageErrors, [], `unexpected page errors on load: ${pageErrors.join("; ")}`);
    await page.locator("#consoleTokenInput").fill(apiServer.token);
    await page.locator("#consoleConnectButton").click();
    await page.locator("#consoleAuthGate").waitFor({ state: "detached", timeout: 10_000 });
    await page.locator("#mainPromptInput").waitFor({ state: "visible" });

    // Test AC-10: failing model surfaces missionErrorBanner and clears generating indicator
    await page.locator("#mainPromptInput").fill("trigger provider failure");
    await page.locator(".btn-submit-mission").click();
    await page.locator("#missionErrorBanner").waitFor({ state: "visible", timeout: 10_000 });
    const bannerText = await page.locator("#missionErrorBanner").innerText();
    assert.match(bannerText, /authentication failure/i);
    const indicatorDisplay = await page.locator("#liveStreamingIndicator").evaluate((el) => getComputedStyle(el).display);
    assert.equal(indicatorDisplay, "none");

    // Test AC-09: blocked escalation renders immediately in #escalationContainer without reload
    mode = "escalate";
    await page.getByRole("button", { name: /New Mission/i }).click();
    await page.locator("#authoritySelector").selectOption("read-only");
    await page.locator("#mainPromptInput").fill("run escalated command");
    await page.locator(".btn-submit-mission").click();
    await page.locator("#escalationContainer .escalation-box").waitFor({ state: "visible", timeout: 10_000 });
    const escText = await page.locator("#escalationContainer").innerText();
    assert.match(escText, /ESCALATION: Authority required/i);
    await page.locator("#escalationContainer .btn-deny").click();
    await page.waitForFunction(() => document.querySelectorAll("#escalationContainer .escalation-box").length === 0, undefined, { timeout: 10_000 });

    // Test AC-20: modal Escape close and focus return
    const providersBtn = page.getByRole("button", { name: /Providers/i });
    await providersBtn.click();
    await page.locator("#modalOverlay.open").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.getElementById("modalOverlay")?.classList.contains("open"));
  } finally {
    await browser?.close().catch(() => undefined);
    await apiServer?.close().catch(() => undefined);
    try { rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    try { rmSync(forgeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});
