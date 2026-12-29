// Repo policy checks that used to live only in bot memory:
// dashes and banned copy, secrets in tracked files, protected paths,
// and the Claude Code Stop hook.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: builds a throwaway git repo for the secrets scan test
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkCopy } from "../scripts/check-copy.mjs";
import { checkSecrets } from "../scripts/check-secrets.mjs";
import { decide, readProtected } from "../scripts/check-protected-files.mjs";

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

test("protected paths fail without approval and pass with approval for the current head", () => {
  const patterns = readProtected(root);
  const head = "a".repeat(40);
  for (const path of [
    "remote/site-pages.mjs",
    "remote/llms-txt.mjs",
    "remote/analytics.mjs",
    "wrangler.toml",
    "status/wrangler.toml",
    "status/migrations/0005_new.sql",
    ".github/workflows/ci.yml",
    "scripts/protected-files.txt",
    "status/src/pages.mjs",
  ]) {
    assert.equal(decide([path], "", head, patterns).ok, false, path);
    const body = "Protected files OK'd by Ryan on " + head + ": " + path;
    assert.equal(decide([path], body, head, patterns).ok, true, path);
  }
  const others = ["README.md", "test/landing.test.mjs", "status/src/routes.mjs"];
  assert.equal(decide(others, "", head, patterns).ok, true);
  assert.equal(decide(["status/migrations-notes.md"], "", head, patterns).ok, true);
});

function failingProject() {
  const dir = mkdtempSync(join(tmpdir(), "stop-hook-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "stop-hook-proof", scripts: { test: 'node -e "process.exit(1)"' } }));
  return dir;
}

function runHook(hookPath, dir, input) {
  return spawnSync(process.execPath, [hookPath], { // tracelamp:ignore tracelamp/shell-execution reason: runs the Stop hook script with node and feeds it hook JSON
    cwd: dir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 120_000,
  }).status;
}

test("Claude Code Stop hook is configured to run the repo tests", () => {
  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
  const commands = settings.hooks.Stop.flatMap((group) => group.hooks.map((h) => h.command));
  assert.ok(commands.some((c) => c.includes("scripts/claude-stop-tests.mjs")), commands.join("; "));
});

test("Stop hook exits 2 when tests fail and stop_hook_active is false", () => {
  const hook = join(root, "scripts", "claude-stop-tests.mjs");
  assert.equal(runHook(hook, failingProject(), { hook_event_name: "Stop", stop_hook_active: false }), 2);
});

test("Stop hook exits 0 when stop_hook_active is true, even if tests fail, so it cannot loop", () => {
  const hook = join(root, "scripts", "claude-stop-tests.mjs");
  assert.equal(runHook(hook, failingProject(), { hook_event_name: "Stop", stop_hook_active: true }), 0);
});

test("Stop hook exits 0 when tests pass", () => {
  const hook = join(root, "scripts", "claude-stop-tests.mjs");
  const dir = mkdtempSync(join(tmpdir(), "stop-hook-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "stop-hook-proof", scripts: { test: 'node -e "process.exit(0)"' } }));
  assert.equal(runHook(hook, dir, { hook_event_name: "Stop", stop_hook_active: false }), 0);
});

test("secrets scan reports a planted key by file and line without printing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "secrets-"));
  spawnSync("git", ["init", "-q"], { cwd: dir }); // tracelamp:ignore tracelamp/shell-execution reason: fixed command: git init in a temp dir
  const fake = "ghp_" + "A".repeat(36);
  writeFileSync(join(dir, "leak.txt"), "ok\n" + fake + "\n");
  spawnSync("git", ["add", "leak.txt"], { cwd: dir }); // tracelamp:ignore tracelamp/shell-execution reason: fixed command: git add in a temp dir
  assert.deepEqual(checkSecrets(dir), ["leak.txt:2: GitHub token"]);
  const run = spawnSync(process.execPath, [join(root, "scripts", "check-secrets.mjs"), dir], { encoding: "utf8" }); // tracelamp:ignore tracelamp/shell-execution reason: runs this repo's secrets scan script with node
  assert.equal(run.status, 1);
  assert.equal((run.stdout + run.stderr).includes(fake), false, "matched text must not be printed");
});
