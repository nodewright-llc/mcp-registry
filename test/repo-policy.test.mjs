// Repo policy checks that used to live only in bot memory:
// dashes and banned copy, secrets in tracked files, protected paths,
// and the Claude Code Stop hook.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkCopy } from "../scripts/check-copy.mjs";
import { checkSecrets } from "../scripts/check-secrets.mjs";
import { APPROVAL_LABEL, decide, readProtected } from "../scripts/check-protected-files.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

test("user-facing copy has no em or en dashes and no banned phrases", () => {
  assert.deepEqual(checkCopy(root), []);
});

test("tracked files contain no secret-shaped strings", () => {
  assert.deepEqual(checkSecrets(root), []);
});

test("copy check flags a dash and a banned phrase in a copy file", () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  writeFileSync(join(dir, "README.md"), "Fast \u2014 and simple.\nRanges 1\u20132.\nAn AI-powered tool.\n");
  const problems = checkCopy(dir);
  assert.equal(problems.length, 3, problems.join("; "));
});

test("copy allowlist lets one exact third-party line through, and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts", "copy-allowlist.txt"), "README.md: Badge \u2014 listed\n");
  writeFileSync(join(dir, "README.md"), "Badge \u2014 listed\n");
  assert.deepEqual(checkCopy(dir), []);
  writeFileSync(join(dir, "README.md"), "Badge \u2014 listed\nOur own \u2014 dash\n");
  assert.deepEqual(checkCopy(dir), ["README.md:2: em dash"]);
});

test("protected paths fail without the approval label and pass with it", () => {
  const patterns = readProtected(root);
  for (const path of [
    "remote/site-pages.mjs",
    "remote/llms-txt.mjs",
    "status/src/pages.mjs",
    "remote/analytics.mjs",
    "wrangler.toml",
    "status/wrangler.toml",
    "status/migrations/0005_new.sql",
    ".github/workflows/ci.yml",
    "scripts/protected-files.txt",
  ]) {
    assert.equal(decide([path], [], patterns).ok, false, path);
    assert.equal(decide([path], [APPROVAL_LABEL], patterns).ok, true, path);
  }
  assert.equal(decide(["README.md", "test/landing.test.mjs", "status/src/routes.mjs"], [], patterns).ok, true);
  assert.equal(decide(["status/migrations-notes.md"], [], patterns).ok, true);
});

test("Claude Code Stop hook is configured to run the repo tests", () => {
  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
  const commands = settings.hooks.Stop.flatMap((group) => group.hooks.map((h) => h.command));
  assert.ok(commands.some((c) => c.includes("scripts/claude-stop-tests.mjs")), commands.join("; "));
  const hook = readFileSync(join(root, "scripts", "claude-stop-tests.mjs"), "utf8");
  assert.match(hook, /"npm", \["test"\]/);
  assert.match(hook, /process\.exit\(2\)/);
});

test("secrets scan reports a planted key by file and line without printing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "secrets-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const fake = "ghp_" + "A".repeat(36);
  writeFileSync(join(dir, "leak.txt"), "ok\n" + fake + "\n");
  spawnSync("git", ["add", "leak.txt"], { cwd: dir });
  assert.deepEqual(checkSecrets(dir), ["leak.txt:2: GitHub token"]);
  const run = spawnSync(process.execPath, [join(root, "scripts", "check-secrets.mjs"), dir], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.equal((run.stdout + run.stderr).includes(fake), false, "matched text must not be printed");
  void cpSync;
});
