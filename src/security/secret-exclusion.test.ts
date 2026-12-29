import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function loadIsPrivateArtifact(): Promise<(p: string) => boolean> {
  const mod = await import(pathToFileURL(join(repoRoot, "scripts", "public-release.mjs")).href) as {
    isPrivateArtifact: (p: string) => boolean;
  };
  return mod.isPrivateArtifact;
}

test("AC-13: QUACK public-release classifier rejects env, .forge, backups, and runtime data", async () => {
  const isPrivateArtifact = await loadIsPrivateArtifact();
  for (const forbidden of [
    ".env",
    ".env.local",
    ".env.production",
    ".envrc",
    ".forge/forge-config.json",
    "dist/.forge/state.json",
    "backups/2026-12-26/snapshot.json",
    "backup/keys.txt",
    "data/audit.jsonl",
    "data/memory.json",
    "node_modules/pkg/.env",
    "node_modules/pkg/credentials.json",
    "private.pem",
    "private.key",
    "secrets.json.bak",
    "secrets.toml",
    "secrets.ini",
    "secrets.conf",
    "secrets.csv",
    "forge-provider-secrets.json",
  ]) {
    assert.equal(isPrivateArtifact(forbidden), true, `expected private artifact rejection for ${forbidden}`);
  }
  assert.equal(isPrivateArtifact("dist/security/secret-provider.js"), false);
  assert.equal(isPrivateArtifact("README.md"), false);
});

test("AC-13: QUACK package.json files and .gitignore exclude .env and runtime secret stores", async () => {
  const isPrivateArtifact = await loadIsPrivateArtifact();
  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { files?: string[] };
  const files = pkg.files ?? [];
  for (const entry of files) {
    assert.equal(isPrivateArtifact(entry), false, `package.json files entry must not be private: ${entry}`);
    assert.doesNotMatch(entry, /^\.env($|\.)/i);
  }
  const gitignore = await readFile(join(repoRoot, ".gitignore"), "utf8");
  for (const pattern of [".env", ".env.*", "credentials.json", "secrets.json", "*.pem", "*.key"]) {
    assert.ok(gitignore.includes(pattern), `.gitignore must exclude ${pattern}`);
  }
});
