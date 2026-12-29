import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Claude Code Stop hook blocks finishing when tests fail", { skip: process.platform === "win32" }, () => {
  const settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"));
  const hook = settings.hooks.Stop[0].hooks[0];
  assert.equal(hook.type, "command");
  const dir = mkdtempSync(join(tmpdir(), "stop-hook-"));
  try {
    const run = (exit) => {
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        name: "stop-hook-fixture",
        scripts: { test: 'node -e "console.log(\'fixture test output\'); process.exit(' + exit + ')"' },
      }));
      const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
      delete env.NODE_TEST_CONTEXT;
      return spawnSync("sh", ["-c", hook.command], { cwd: tmpdir(), env, encoding: "utf8" });
    };
    const pass = run(0);
    assert.equal(pass.status, 0, pass.stderr);
    const fail = run(1);
    assert.equal(fail.status, 2, fail.stderr);
    assert.match(fail.stderr, /fixture test output/);
    assert.match(fail.stderr, /Fix the failures before finishing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
