import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("AC-22: start.js enforces Node >=22.5.0 and gates auto-install behind explicit opt-in", () => {
  const startJs = readFileSync(join(repoRoot, "start.js"), "utf8");
  const startSh = readFileSync(join(repoRoot, "start.sh"), "utf8");
  const startBat = readFileSync(join(repoRoot, "start.bat"), "utf8");
  const troubleshooting = readFileSync(join(repoRoot, "docs", "TROUBLESHOOTING.md"), "utf8");

  assert.match(startJs, /majorVersion < 22 \|\| \(majorVersion === 22 && minorVersion < 5\)/);
  assert.match(startJs, />= 22\.5\.0/);
  assert.match(startSh, />= 22\.5\.0/);
  assert.match(startBat, />= 22\.5\.0/);
  assert.match(troubleshooting, />= 22\.5\.0/);
  assert.doesNotMatch(startSh, />=\s*20\b/);
  assert.doesNotMatch(startBat, />=\s*20\b/);
  assert.match(startJs, /--auto-install/);
  assert.match(startJs, /QUACK_AUTO_INSTALL/);

  // Simulated older Node versions (20.18.0, 22.4.0) must exit cleanly with status 1
  for (const fakeVer of ["v20.18.0", "v22.4.0"]) {
    const res = spawnSync(
      process.execPath,
      ["-e", `Object.defineProperty(process, 'version', { value: '${fakeVer}' }); import('file:///${join(repoRoot, "start.js").replaceAll("\\", "/")}');`],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(res.status, 1, `expected exit 1 for ${fakeVer}`);
    assert.match(res.stderr, /Requires Node\.js >= 22\.5\.0/i);
  }

  // Outdated node_modules without --auto-install must fail closed instead of running npm install silently
  const tmp = mkdtempSync(join(tmpdir(), "quack-launcher-"));
  try {
    writeFileSync(join(tmp, "start.js"), startJs, "utf8");
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "launcher-test" }), "utf8");
    const res = spawnSync(process.execPath, [join(tmp, "start.js")], {
      cwd: tmp,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /--auto-install|QUACK_AUTO_INSTALL=1/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
