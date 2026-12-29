import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { chromium } from "playwright-core";
import { createQuackSystem } from "../distributions/swe-system.js";
import { QuackHttpServer } from "../server/index.js";
import { studioScript } from "./web/studio.js";

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

test("AC-01: askConsoleModel parses split-chunk SSE and escapes all untrusted HTML/XSS payloads", async () => {
  const script = studioScript();
  const elements = new Map<string, Record<string, unknown>>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      elements.set(id, { id, value: "", innerHTML: "", textContent: "", scrollTop: 0, scrollHeight: 100, hidden: false, className: "", addEventListener() {} });
    }
    return elements.get(id)!;
  };
  getEl("console-input").value = "test <script>alert(1)</script>";

  const enc = new TextEncoder();
  const chunks = [
    enc.encode(": governed-stream\r\n\r\nevent: model.stream.chunk\r\ndata: {\"payload\":{\"text\":\"Hello "),
    enc.encode("<img src=x onerror=alert(1)> \"}}\r"),
    enc.encode("\n\nevent: model.stream.chunk\r\ndata: {\"payload\":{\"text\":\"line1\"}}\r\ndata: {\"ignored\":true}\r\n\r\n"),
    enc.encode("data: {malformed-json\r\n\r\n"),
    enc.encode("data: {\"payload\":{\"text\":\"<svg onload=alert(2)>\",\"done\":false}}\r\n\r\n"),
    enc.encode("event: model.stream.chunk\r\ndata: {\"payload\":{\"text\":\"\",\"done\":true}}\r\n\r\n"),
  ];
  let idx = 0;
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[idx++] };
          },
        };
      },
    },
  });

  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      documentElement: { setAttribute: () => {}, getAttribute: () => "dark" },
    },
    window: { addEventListener: () => {}, confirm: () => true, prompt: () => null },
    location: { hash: "#console", reload: () => {} },
    localStorage: { getItem: () => "1", setItem: () => {} },
    fetch: mockFetch,
    TextDecoder,
    EventSource: class { addEventListener() {} },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    encodeURIComponent,
  };
  vm.runInNewContext(script, sandbox);
  await (sandbox.askConsoleModel as () => Promise<void>)();
  const html = String(getEl("console-log").innerHTML);
  assert.doesNotMatch(html, /<img\b/i);
  assert.doesNotMatch(html, /<svg\b/i);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /data:\s*\{/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;svg onload=alert\(2\)&gt;/);

  // Also verify rejected HTTP statusText/error message XSS is escaped
  const errFetch = async () => ({
    ok: false,
    status: 403,
    statusText: "<img src=x onerror=alert(9)>",
    json: async () => ({ error: { message: "<svg onload=alert(10)>" } }),
  });
  sandbox.fetch = errFetch;
  await (sandbox.askConsoleModel as () => Promise<void>)();
  const htmlAfterErr = String(getEl("console-log").innerHTML);
  assert.doesNotMatch(htmlAfterErr, /<svg\b/i);
  assert.match(htmlAfterErr, /Governed stream rejected:/);
  assert.match(htmlAfterErr, /&lt;svg onload=alert\(10\)&gt;/);
});

test("AC-26: governed-mission fallback sets mode='governed' and suppresses legacy Resume control", async () => {
  const script = studioScript();
  const pageEl = { innerHTML: "" };
  const elements = new Map<string, Record<string, unknown>>();
  const getEl = (id: string) => {
    if (id === "studio-page") return pageEl;
    if (!elements.has(id)) {
      elements.set(id, { id, textContent: "", innerHTML: "", value: "", hidden: false, className: "", addEventListener() {} });
    }
    return elements.get(id)!;
  };
  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: getEl,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      documentElement: { setAttribute: () => {}, getAttribute: () => "dark" },
    },
    window: { addEventListener: () => {}, confirm: () => true, prompt: () => null },
    location: { hash: "#missions", reload: () => {} },
    localStorage: { getItem: () => "1", setItem: () => {} },
    fetch: async (url: string) => {
      if (url.includes("/governed-missions/")) {
        return { ok: true, status: 200, statusText: "OK", headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ missionId: "gov-1", goal: "Governed", state: "FAILED" }), json: async () => ({ missionId: "gov-1", goal: "Governed", state: "FAILED" }) };
      }
      return { ok: false, status: 404, statusText: "Not Found", headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify({ error: { message: "Not found" } }), json: async () => ({ error: { message: "Not found" } }) };
    },
    TextDecoder,
    EventSource: class { addEventListener() {} },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    encodeURIComponent,
  };
  assert.match(script, /id="mission-resume"/);
  vm.runInNewContext(script, sandbox);
  await (sandbox.renderMission as (id: string) => Promise<void>)("gov-1");
  assert.doesNotMatch(pageEl.innerHTML, /id="mission-resume"|>Resume<\/button>/i);
  assert.match(pageEl.innerHTML, /Governed/);
});

test("AC-01 browser E2E: live Control Room console never renders raw SSE or executes model XSS", { skip: !existsSync(edgePath) }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "quack-xss-e2e-"));
  const system = createQuackSystem({ dataDir, workspaceRoot: process.cwd() });
  const server = new QuackHttpServer({ system, port: 0, authentication: false });
  const browser = await chromium.launch({ executablePath: edgePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(() => localStorage.setItem("quack-setup-complete", "1"));
  const page = await context.newPage();

  try {
    await server.start();
    await page.route("**/models/stream", async (route) => {
      const sse = [
        ": governed-stream",
        "",
        "event: model.stream.chunk",
        `data: ${JSON.stringify({ type: "model.stream.chunk", payload: { text: "Safe prefix <img src=x onerror=\"window.__xssExecuted=true\"> <script>window.__xssExecuted=true</script>", done: false } })}`,
        "",
        "event: model.stream.chunk",
        `data: ${JSON.stringify({ type: "model.stream.chunk", payload: { text: "", done: true } })}`,
        "",
      ].join("\n");
      await route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
        body: sse,
      });
    });

    await page.goto(`${server.address().url}/dashboard#console`, { waitUntil: "networkidle" });
    await page.locator("#console-input").fill("xss probe");
    await page.locator("#console-ask").click();
    await page.waitForFunction(() => (document.getElementById("console-log")?.textContent ?? "").includes("Safe prefix"));

    const xssExecuted = await page.evaluate(() => Boolean((window as unknown as { __xssExecuted?: boolean }).__xssExecuted));
    assert.equal(xssExecuted, false);
    const logText = await page.locator("#console-log").innerText();
    assert.equal(/data:\s*\{/.test(logText), false, "raw SSE frame must not appear in console text");
    assert.match(logText, /<img src=x onerror=/);
    const imgCount = await page.locator("#console-log img, #console-log svg, #console-log script").count();
    assert.equal(imgCount, 0, "untrusted model HTML tags must never become DOM elements");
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
