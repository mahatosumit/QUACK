// test/harness/executable.test.ts
// Windows shim resolution without a shell.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCommand, CommandResolutionError } from "../../src/environments/harness/executable.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "forge-exe-"));
}

test("resolveCommand: plain executable on PATH", () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "mytool.exe"), "");
    const resolved = resolveCommand("mytool", { platform: "win32", pathEnv: dir });
    assert.deepEqual(resolved.argv, [join(dir, "mytool.exe")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCommand: npm .cmd shim resolves to its real .exe target", () => {
  const dir = tempDir();
  try {
    const targetDir = join(dir, "node_modules", "@vendor", "cli", "bin");
    mkdirSync(targetDir, { recursive: true });
    const target = join(targetDir, "tool.exe");
    writeFileSync(target, "");
    writeFileSync(
      join(dir, "tool.cmd"),
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@vendor\\cli\\bin\\tool.exe"   %*\r\n',
    );
    const resolved = resolveCommand("tool", { platform: "win32", pathEnv: dir });
    assert.deepEqual(resolved.argv, [target]);
    assert.match(resolved.source, /npm shim/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCommand: JS shim resolves to node + script", () => {
  const dir = tempDir();
  try {
    const script = join(dir, "cli.js");
    writeFileSync(script, "");
    writeFileSync(
      join(dir, "jstool.cmd"),
      '@ECHO off\r\n"%_prog%" "%dp0%\\cli.js" %*\r\n',
    );
    const resolved = resolveCommand("jstool", { platform: "win32", pathEnv: dir });
    assert.deepEqual(resolved.argv, ["node", script]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCommand: missing command fails closed", () => {
  assert.throws(() => resolveCommand("definitely-not-installed-xyz", { platform: "win32", pathEnv: "" }), CommandResolutionError);
  assert.throws(() => resolveCommand(join(tmpdir(), "nope", "binary.exe")), CommandResolutionError);
});
