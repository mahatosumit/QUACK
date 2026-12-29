import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { AxeBuilder } from "@axe-core/playwright";
import { createQuackSystem } from "../distributions/swe-system.js";
import { QueuedApprovalCallback } from "../security/approval-queue.js";
import { QuackHttpServer } from "../server/index.js";

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

test("Control Room browser E2E passes keyboard and serious axe gates", { skip: !existsSync(edgePath) }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "quack-control-room-"));
  // P2 Approval Center surface needs the queue-backed approver wired.
  const system = createQuackSystem({ dataDir, workspaceRoot: process.cwd(), approver: new QueuedApprovalCallback() });
  const server = new QuackHttpServer({ system, port: 0, authToken: "browser-fixture" });
  const browser = await chromium.launch({ executablePath: edgePath, headless: true });
  const context = await browser.newContext({ httpCredentials: { username: "quack", password: "browser-fixture" }, viewport: { width: 1366, height: 768 } });
  await context.addInitScript(() => localStorage.setItem("quack-setup-complete", "1"));
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("response", (response) => { if (response.status() >= 400) { consoleErrors.push(`HTTP ${response.status()} ${response.url()} ${response.request().resourceType()}`); } });
  page.on("request", (request) => { if (request.url().endsWith("/undefined")) console.log("UNDEFINED REQUEST", request.resourceType(), request.frame()?.url()); });

  try {
    await server.start();
    await page.goto(`${server.address().url}/dashboard`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Overview", exact: true }).waitFor();
    assert.equal(await page.locator("#runtime-label").textContent(), "Runtime connected");

    await page.getByRole("link", { name: "Models", exact: true }).click();
    await page.getByRole("heading", { name: "Provider Control Center" }).waitFor();
    await page.getByRole("link", { name: "Actions", exact: true }).click();
    await page.getByRole("heading", { name: "Capability catalog" }).waitFor();
    // P2 Mission Control + Approval Center surfaces must render without
    // client errors (empty-state or populated) and stay accessible.
    await page.getByRole("link", { name: /Approvals/, exact: true }).click();
    await page.getByRole("heading", { name: "Approval queue" }).waitFor();
    await page.getByRole("link", { name: "Missions", exact: true }).click();
    await page.getByRole("heading", { name: "Mission Control" }).waitFor();
    // P6 Agent workspace renders registry + assignment state.
    await page.getByRole("link", { name: "Agents", exact: true }).click();
    await page.getByRole("heading", { name: "Agent workspace" }).waitFor();
    // P7 Trace Center + Audit render without client errors.
    await page.getByRole("link", { name: "Traces", exact: true }).click();
    await page.getByRole("heading", { name: "Trace Center", level: 2 }).waitFor();
    await page.getByRole("link", { name: "Audit", exact: true }).click();
    await page.getByRole("heading", { name: "Audit", level: 2 }).waitFor();
    await page.getByRole("link", { name: "Artifacts", exact: true }).click();
    await page.getByRole("heading", { name: "Artifacts", level: 2 }).waitFor();
    // Operational surfaces: Skills, Automation, Knowledge & Evidence, System, Settings.
    await page.getByRole("link", { name: "Skills", exact: true }).click();
    await page.getByRole("heading", { name: "Skills workspace", level: 2 }).waitFor();
    await page.getByRole("link", { name: "Automation", exact: true }).click();
    await page.getByRole("heading", { name: "Automation workspace", level: 2 }).waitFor();
    // Functional automation flow: create a durable manual automation, run it,
    // pause and resume it. Runs always launch an ordinary governed mission.
    await page.locator("#auto-name").fill("E2E governed automation");
    await page.locator("#auto-objective").fill("Inspect the workspace and summarize findings.");
    await page.getByRole("button", { name: "Create automation" }).click();
    await page.getByText("Automation definition created.").waitFor();
    const automationRow = page.locator("tr", { hasText: "E2E governed automation" });
    await automationRow.getByRole("button", { name: "Run now" }).click();
    await page.getByText(/Automation run submitted \(/).waitFor();
    await page.locator("table").nth(1).locator("tbody tr").first().waitFor();
    await automationRow.getByRole("button", { name: "Pause" }).click();
    await page.getByText("Automation paused.").waitFor();
    await automationRow.getByRole("button", { name: "Resume" }).click();
    await page.getByText("Automation resumed.").waitFor();
    // Functional Company Brain flow: ingest a source, ask a grounded question,
    // inspect provenance, and run the baseline evaluation harness.
    await page.getByRole("link", { name: "Company Brain", exact: true }).click();
    await page.getByRole("heading", { name: "Company Brain workspace", level: 2 }).waitFor();
    await page.locator("#cb-title").fill("E2E Return Policy");
    await page.locator("#cb-source-uri").fill("kb://e2e/return-policy.md");
    await page.locator("#cb-content").fill("Refunds are available within 30 days of purchase. Contact support with your order number.");
    await page.getByRole("button", { name: "Ingest document" }).click();
    await page.getByText(/Document ingested as v1/).waitFor();
    await page.getByText("E2E Return Policy").first().waitFor();
    await page.locator("#cb-query").fill("How long do refunds take?");
    await page.getByRole("button", { name: "Ask", exact: true }).click();
    await page.getByText(/Refunds are available within 30 days/).first().waitFor();
    await page.getByRole("heading", { name: /Citations/ }).waitFor();
    await page.getByRole("button", { name: "Inspect", exact: true }).click();
    await page.getByRole("heading", { name: /E2E Return Policy v1/ }).waitFor();
    await page.locator("#cb-run-eval").click();
    await page.getByText("PASSED baseline regression gates").waitFor({ timeout: 30000 });
    await page.getByText("Evaluation passed all baseline gates.").waitFor();
    await page.getByRole("link", { name: /Knowledge & Evidence/ }).click();
    await page.getByRole("heading", { name: "Evaluation history", level: 2 }).waitFor();
    await page.getByRole("link", { name: /System & Observability/ }).click();
    await page.getByRole("heading", { name: "System Diagnostics", level: 2 }).waitFor();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("heading", { name: "Runtime Settings", level: 2 }).waitFor();
    // P3 Console: conversational composer renders, accepts a mission, and
    // the conversation records the real accepted state.
    await page.getByRole("link", { name: "Console", exact: true }).click();
    await page.getByRole("heading", { name: "Conversation" }).waitFor();
    await page.locator("#console-input").fill("Inspect the workspace and summarize findings.");
    await page.locator("#console-submit").click();
    await page.getByText(/accepted \(/).waitFor();

    await page.keyboard.press("Tab");
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY");
    await page.locator("#theme-toggle").click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");

    const results = await new AxeBuilder({ page }).analyze();
    const blocking = results.violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious");
    if (blocking.length > 0) console.error(JSON.stringify(blocking.map((violation) => ({ id: violation.id, nodes: violation.nodes.map((node) => node.target) }))));
    assert.deepEqual(blocking.map((violation) => ({ id: violation.id, nodes: violation.nodes.length })), []);
    assert.deepEqual(consoleErrors, []);
  } catch (error) {
    console.error("Control Room E2E failure:", error);
    throw error;
  } finally {
    await context.close();
    await browser.close();
    await server.stop();
    await system.airm.shutdown();
    await system.dnpl.shutdown();
    await system.ucp.runtime.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});
