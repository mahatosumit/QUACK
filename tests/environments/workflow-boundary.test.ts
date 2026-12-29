import type { WorkspacePath, Sha256Hex, Argv } from "../../src/contracts/index.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalEnvironment, CanonicalPathEnvironment } from "../../src/environments/local.js";

test("canonical workflow file bindings fail closed after an in-workspace junction replacement", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-boundary-"));
  try {
    mkdirSync(join(root, "src", "selected"), { recursive: true });
    mkdirSync(join(root, "secret"), { recursive: true });
    writeFileSync(join(root, "src", "selected", "inside.ts"), "selected");
    writeFileSync(join(root, "secret", "inside.ts"), "unselected");
    const base = new LocalEnvironment(root);
    const bound = new CanonicalPathEnvironment(base, new Map([["src/selected/inside.ts", "src/selected/inside.ts"]]));

    rmSync(join(root, "src", "selected"), { recursive: true, force: true });
    symlinkSync(join(root, "secret"), join(root, "src", "selected"), "junction");
    assert.throws(() => bound.readFile("src/selected/inside.ts" as never), /path escapes|canonical/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("filesystem capability uses compare-and-swap for writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-cas-"));
  try {
    const file = join(root, "file.txt");
    writeFileSync(file, "A");
    const env = new LocalEnvironment(root);
    let casCalls = 0;
    const original = env.compareAndSwapFile.bind(env);
    env.compareAndSwapFile = (...args) => {
      casCalls++;
      writeFileSync(file, "CONCURRENT");
      return original(...args);
    };
    const content = new TextEncoder().encode("B");
    const ref = "b".repeat(64);
    const impl = (await import("../../src/capabilities/index.js")).builtinCapabilities().get("fs")!;
    await assert.rejects(() => impl.run(
      { capability: "fs", args: { op: "write", path: ("file.txt") as WorkspacePath, contentRef: (ref) as Sha256Hex, expectedBeforeHash: ("559aead08264d5795d3909718cdd05abd49572e84fe55590eef31a88a08fdffd") as Sha256Hex } },
      {
        workspaceRoot: root,
        environment: env,
        environmentKind: "local",
        secrets: new Map(),
        capture: () => ref,
        artifactBytes: (hash) => hash === ref ? content : null,
        urlAuthority: () => false,
        criterionResolver: () => null,
        signal: new AbortController().signal,
      },
      { timeoutMs: 1000, signal: new AbortController().signal, isolationProfile: "sandboxed" },
    ));
    assert.equal(casCalls, 1);
    assert.equal(new TextDecoder().decode(env.readFile("file.txt" as never)), "CONCURRENT");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
