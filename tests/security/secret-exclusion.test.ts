import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const forgeRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("AC-13: FORGE packaging, .gitignore, and .dockerignore exclude .env, backups, and runtime state", async () => {
  const pkg = JSON.parse(await readFile(join(forgeRoot, "package.json"), "utf8")) as { files?: string[] };
  const files = pkg.files ?? [];
  assert.ok(!files.includes(".env"), "package.json files must never include .env");
  assert.ok(!files.includes(".forge"), "package.json files must never include .forge");
  assert.ok(!files.includes("backups"), "package.json files must never include backups");

  const gitignore = await readFile(join(forgeRoot, ".gitignore"), "utf8");
  for (const line of [".env", ".env.*", "!.env.example", ".forge/", "backups/", "*.jsonl", "*.pem", "*.key"]) {
    assert.ok(gitignore.includes(line), `.gitignore must contain ${line}`);
  }

  const dockerignore = await readFile(join(forgeRoot, ".dockerignore"), "utf8");
  for (const line of [".env", ".env.*", "!.env.example", ".forge", "backups", "data", "*.jsonl", "*.pem", "*.key"]) {
    assert.ok(dockerignore.includes(line), `.dockerignore must contain ${line}`);
  }
});
