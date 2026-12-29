import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeApi } from "../../src/api/server.js";

function get(port: number, path = "/", headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("console: a remote bind fails closed without explicit operator origins", () => {
  const ws = mkdtempSync(join(tmpdir(), "forge-console-"));
  try {
    for (const host of ["0.0.0.0", "::", "192.0.2.1"]) {
      assert.throws(() => new ForgeApi({
        workspaceRoot: ws, dataDir: join(ws, "data"), host,
        modelFn: { async *complete() {} },
      }), /allowedOrigins|FORGE_ALLOWED_ORIGINS/);
    }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test("console: wildcard listener never discloses its bearer, even with forged loopback Host", async () => {
  const ws = mkdtempSync(join(tmpdir(), "forge-console-"));
  const options = {
    workspaceRoot: ws, dataDir: join(ws, "data"), host: "0.0.0.0",
    allowedOrigins: ["http://console.example:3000"],
    modelFn: { async *complete() {} },
  };
  const api = new ForgeApi(options);
  try {
    await api.listen();
    for (const host of [`127.0.0.1:${api.port}`, "localhost", "console.example:3000"]) {
      const root = await get(api.port, "/", { host });
      assert.equal(root.status, 200);
      assert.ok(!root.body.includes(api.token), "unauthenticated HTML must contain no server bearer");
      assert.match(root.body, /id="consoleTokenInput"/);
      assert.equal(root.headers["cache-control"], "no-store");
      assert.equal(root.headers["referrer-policy"], "no-referrer");
      assert.equal(root.headers["x-frame-options"], "DENY");
    }
    assert.equal((await get(api.port, "/health")).status, 401);
    assert.equal((await get(api.port, "/health?token=" + api.token)).status, 401);
    const authed = await get(api.port, "/health", {
      host: "console.example:3000", origin: "http://console.example:3000",
      authorization: `Bearer ${api.token}`,
    });
    assert.equal(authed.status, 200, "operator-configured remote origin can still use the API");
  } finally {
    await api.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("console: forged Host and cross-origin requests fail even with a valid bearer", async () => {
  const ws = mkdtempSync(join(tmpdir(), "forge-console-"));
  const options = {
    workspaceRoot: ws, dataDir: join(ws, "data"), host: "0.0.0.0",
    allowedOrigins: ["http://console.example:3000"],
    modelFn: { async *complete() {} },
  };
  const api = new ForgeApi(options);
  try {
    await api.listen();
    for (const headers of [
      { host: "attacker.example" },
      { host: `0.0.0.0:${api.port}` },
      { origin: "https://attacker.example" },
      { origin: "null" },
      { origin: "http://console.example:3001" },
      { host: "attacker.example", "x-forwarded-host": "console.example:3000" },
    ]) {
      for (const path of ["/", "/health"]) {
        const res = await get(api.port, path, { ...headers, authorization: `Bearer ${api.token}` } as unknown as Record<string, string>);
        assert.equal(res.status, 403, JSON.stringify({ path, headers }));
        assert.ok(!res.body.includes(api.token));
      }
    }
  } finally {
    await api.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("console: remote opt-in rejects wildcard and malformed origins", () => {
  const ws = mkdtempSync(join(tmpdir(), "forge-console-"));
  try {
    for (const origin of ["*", "http://0.0.0.0:3000", "http://[::]:3000", "http://*.example", "null", "file:///tmp/console", "http://console.example/path", "http://user:pass@console.example", "http://console.example/#secret"]) {
      const options = {
        workspaceRoot: ws, dataDir: join(ws, "data"), host: "0.0.0.0",
        allowedOrigins: [origin], modelFn: { async *complete() {} },
      };
      assert.throws(() => new ForgeApi(options), /origin/i, origin);
    }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
