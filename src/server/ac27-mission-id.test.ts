import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuackSystem } from "../distributions/swe-system.js";
import { QuackHttpServer } from "./control-room.js";

test("AC-27: POST /governed-missions validates missionId format and rejects duplicates with 409", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "quack-ac27-data-"));
  const ws = mkdtempSync(join(tmpdir(), "quack-ac27-ws-"));
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  });
  const system = createQuackSystem({ dataDir, workspaceRoot: ws });
  const server = new QuackHttpServer({ system, port: 0, authentication: false });
  t.after(async () => {
    await server.stop();
    await system.airm?.shutdown?.().catch(() => undefined);
    await system.dnpl?.shutdown?.().catch(() => undefined);
    await system.ucp?.runtime?.shutdown?.().catch(() => undefined);
  });
  await server.start();
  const base = server.address().url;

  const badRes = await fetch(`${base}/governed-missions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-quack-csrf": "1" },
    body: JSON.stringify({ missionId: "../escape/bad", objective: "test" }),
  });
  assert.equal(badRes.status, 400);

  const okRes = await fetch(`${base}/governed-missions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-quack-csrf": "1" },
    body: JSON.stringify({ missionId: "gov_unique_1", objective: "first mission" }),
  });
  assert.equal(okRes.status, 202);

  const dupRes = await fetch(`${base}/governed-missions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-quack-csrf": "1" },
    body: JSON.stringify({ missionId: "gov_unique_1", objective: "overwrite attempt" }),
  });
  assert.equal(dupRes.status, 409);
});
