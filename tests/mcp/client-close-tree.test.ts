// MCP close() must reap grandchildren on every platform (not just via
// process-group kill, which is unreliable when group leadership does not
// hold — see GATE B). Benign fixture only: sleeper processes in temp dirs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "../../src/mcp/client.js";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (cond()) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    return cond();
  } catch {
    return false;
  }
}

test("MCP close() terminates the server and its grandchildren (no orphans)", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "forge-mcp-close-"));
  const pidFile = join(tmp, "grandchild.pid");
  writeFileSync(
    join(tmp, "server.js"),
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  const client = new McpClient({
    id: "audit-close-probe",
    name: "audit",
    command: process.execPath,
    args: [join(tmp, "server.js")],
    cwd: tmp,
    env: {},
    enabled: true,
  });
  try {
    await client.connect();
    assert.ok(await waitFor(() => {
      try {
        readFileSync(pidFile, "utf8");
        return true;
      } catch {
        return false;
      }
    }, 10000), "grandchild pid file must appear");
    const serverPid = client.pid!;
    const gcPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(alive(serverPid) && alive(gcPid), "both processes alive before close");
    await client.close();
    assert.ok(await waitFor(() => !alive(serverPid), 8000), "server must be dead after close");
    assert.ok(await waitFor(() => !alive(gcPid), 8000), "grandchild must be dead after close (no orphans)");
  } finally {
    try {
      const p = client.pid;
      if (p) process.kill(p, "SIGKILL");
    } catch {}
    rmSync(tmp, { recursive: true, force: true });
  }
});
