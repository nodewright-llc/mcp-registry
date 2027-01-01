// Repo policy checks that used to live only in bot memory:
// dashes and banned copy, secrets in tracked files, protected paths,
// and the Claude Code Stop hook.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: builds throwaway fixtures for repo policy tests
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkCopy } from "../scripts/check-copy.mjs";
import { checkTapNoSkips } from "../scripts/check-no-skipped-tests.mjs";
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

test("protected paths fail without approval and pass with a verified approval", () => {
  const patterns = readProtected(root);
  const head = "a".repeat(40);
  const claim = "Protected files OK'd by Ryan on " + head + ": ";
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
    for (const none of [undefined, null, {}, { approved: false }, { approved: "true" }, claim + path]) {
      assert.equal(decide([path], none, patterns).ok, false, path);
    }
    assert.equal(decide([path], { approved: true }, patterns).ok, true, path);
  }
  const others = ["README.md", "test/landing.test.mjs", "status/src/routes.mjs"];
  assert.equal(decide(others, null, patterns).ok, true);
  assert.equal(decide(["status/migrations-notes.md"], null, patterns).ok, true);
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

function parseMinNodeEngine(spec) {
  const match = String(spec ?? "").match(/^>=(\d+)\.(\d+)(?:\.(\d+))?$/);
  assert.ok(match, `expected engines.node to match >=major.minor, got ${JSON.stringify(spec)}`);
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function workflowJobBlock(source, name) {
  const match = source.replace(/\r\n/g, "\n").match(
    new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n  [a-z0-9-]+:\\n|$)`),
  );
  assert.ok(match, `missing job ${name}`);
  return match[0];
}

test("engines.node, mcp-lock/action.yml default Node, CI matrix, and docs stay consistent (>=22.13)", () => {
  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lockPkg = JSON.parse(readFileSync(join(root, "mcp-lock", "package.json"), "utf8"));
  assert.equal(rootPkg.engines?.node, lockPkg.engines?.node, "both package.json files must share engines.node");

  const min = parseMinNodeEngine(rootPkg.engines?.node);
  assert.ok(
    min.major > 22 || (min.major === 22 && min.minor >= 13),
    `engines.node must be >=22.13 for node:sqlite, got ${rootPkg.engines?.node}`,
  );

  const action = readFileSync(join(root, "mcp-lock", "action.yml"), "utf8").replace(/\r\n/g, "\n");
  const nodeInputBlock = action.match(/^  node-version:\n(?:    .*\n)*/m)?.[0];
  assert.ok(nodeInputBlock, "mcp-lock/action.yml must declare inputs.node-version");
  const actionDefault = nodeInputBlock.match(/^\s*default:\s*"?(\d+)(?:\.\d+)*"?\s*$/m)?.[1];
  assert.ok(actionDefault, "mcp-lock/action.yml inputs.node-version must have a numeric default");
  const actionMajor = Number(actionDefault);
  assert.ok(
    actionMajor >= min.major,
    `mcp-lock/action.yml default Node ${actionMajor} must be >= engines major ${min.major}`,
  );
  assert.ok(
    nodeInputBlock.includes(`${min.major}.${min.minor}+`),
    `mcp-lock/action.yml node-version description must mention ${min.major}.${min.minor}+`,
  );

  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8").replace(/\r\n/g, "\n");
  const testJob = workflowJobBlock(ci, "test");
  const matrixLine = testJob.match(/^\s*node:\s*\[([^\]]+)\]/m)?.[1];
  assert.ok(matrixLine, "ci.yml test job must declare matrix.node");
  const matrixMajors = matrixLine
    .split(",")
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean)
    .map((entry) => {
      assert.match(entry, /^\d+$/, `matrix.node entry must be a major version, got ${entry}`);
      return Number(entry);
    });

  assert.ok(matrixMajors.length >= 2, "ci.yml matrix.node must test at least two Node majors");
  for (const major of matrixMajors) {
    assert.ok(
      major >= min.major,
      `ci.yml matrix includes Node ${major}, below engines.node ${rootPkg.engines.node}`,
    );
  }
  assert.ok(matrixMajors.includes(min.major), `ci.yml matrix must include engines major ${min.major}`);
  assert.ok(
    matrixMajors.includes(actionMajor),
    `ci.yml matrix must include mcp-lock/action.yml default Node ${actionMajor}`,
  );
  assert.match(testJob, /--test-reporter=tap/, "ci.yml must emit TAP output to detect skipped tests");
  assert.match(testJob, /node scripts\/check-no-skipped-tests\.mjs/, "ci.yml must fail when tests are skipped");

  for (const docPath of ["README.md", "mcp-lock/README.md", ".claude/skills/verify/SKILL.md"]) {
    const doc = readFileSync(join(root, docPath), "utf8");
    assert.doesNotMatch(doc, /Node(?:\.js)?\s+18\b/, `${docPath} must not reference Node 18`);
    assert.ok(doc.includes(`${min.major}.${min.minor}`), `${docPath} must mention ${min.major}.${min.minor}`);
  }
});

test("every publish workflow runs the full npm test before publishing", () => {
  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const min = parseMinNodeEngine(rootPkg.engines?.node);
  const workflowsDir = join(root, ".github", "workflows");
  const publishWorkflows = readdirSync(workflowsDir)
    .filter((name) => /^publish.*\.(?:yml|yaml)$/.test(name))
    .sort();

  assert.ok(publishWorkflows.includes("publish.yml"));
  assert.ok(publishWorkflows.includes("publish-mcp-lock.yml"));
  assert.ok(publishWorkflows.includes("publish-mcp-registry.yml"));

  for (const name of publishWorkflows) {
    const yml = readFileSync(join(workflowsDir, name), "utf8").replace(/\r\n/g, "\n");
    const testJob = workflowJobBlock(yml, "test");
    const publishJob = workflowJobBlock(yml, "publish");

    assert.match(testJob, /^\s*run:\s*npm test\s*$/m, `${name}: test job must run the full npm test`);
    assert.doesNotMatch(testJob, /node --test\s+test\//, `${name}: test job must not narrow to a subset of test files`);
    assert.doesNotMatch(testJob, /id-token:\s*write/, `${name}: test job must not request id-token: write`);

    const nodeMatch = testJob.match(/node-version:\s*"?(\d+)(?:\.\d+)*"?/);
    assert.ok(nodeMatch, `${name}: test job must configure node-version`);
    assert.ok(
      Number(nodeMatch[1]) >= min.major,
      `${name}: test job Node ${nodeMatch[1]} must be >= ${min.major}`,
    );

    assert.match(
      publishJob,
      /^\s*needs:\s*(?:test|\[[^\]]*\btest\b[^\]]*\])\s*$/m,
      `${name}: publish job must depend on the test job`,
    );
  }
});

test("no-skips checker accepts clean TAP and rejects skipped tests, skipped suites, or missing summaries", () => {
  const clean = [
    "TAP version 13",
    "# Subtest: passes",
    "ok 1 - passes",
    "# Subtest: name with \\# SKIP inside",
    "ok 2 - name with \\# SKIP inside",
    "  ---",
    "  note: 'ok 99 - fake # SKIP inside yaml diagnostic'",
    "  ...",
    "1..2",
    "# tests 2",
    "# suites 0",
    "# pass 2",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
  ].join("\n");
  assert.equal(checkTapNoSkips(clean).ok, true);

  const withSkippedTest = clean.replace("# skipped 0", "# skipped 1").replace("ok 1 - passes", "ok 1 - passes # SKIP reason");
  assert.equal(checkTapNoSkips(withSkippedTest).ok, false);

  const withSkippedSuite = [
    "TAP version 13",
    "ok 1 - passes",
    "ok 2 - skipped suite # SKIP",
    "1..2",
    "# tests 1",
    "# suites 1",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
  ].join("\n");
  assert.equal(checkTapNoSkips(withSkippedSuite).ok, false);

  assert.equal(checkTapNoSkips("").ok, false);
  assert.equal(checkTapNoSkips("# tests 0\n# skipped 0\n").ok, false);

  const dir = mkdtempSync(join(tmpdir(), "no-skips-"));
  try {
    const testFile = join(dir, "sample.test.mjs");
    const tapFile = join(dir, "sample.tap");
    writeFileSync(testFile, 'import test from "node:test";\ntest("skipped case", { skip: "example" }, () => {});\n');
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const tapRun = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-reporter-destination=${tapFile}`, testFile], { // tracelamp:ignore tracelamp/shell-execution reason: runs node --test on a throwaway skipped test file
      env: cleanEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(tapRun.status, 0, tapRun.stderr);

    const checkRun = spawnSync(process.execPath, [join(root, "scripts", "check-no-skipped-tests.mjs"), tapFile], { // tracelamp:ignore tracelamp/shell-execution reason: runs this repo's no-skips checker script with node
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(checkRun.status, 1);
    assert.match(checkRun.stderr, /recorded 1 skipped test/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Dependabot config covers github-actions and the pip requirements in .github", () => {
  const dependabot = readFileSync(join(root, ".github", "dependabot.yml"), "utf8").replace(/\r\n/g, "\n");
  assert.match(dependabot, /^version:\s*2$/m);
  assert.match(dependabot, /package-ecosystem:\s*"?github-actions"?\n\s*directory:\s*"?\/"?/);
  assert.match(dependabot, /package-ecosystem:\s*"?github-actions"?\n\s*directory:\s*"?\/mcp-lock"?/);
  assert.match(dependabot, /package-ecosystem:\s*"?pip"?\n\s*directory:\s*"?\/\.github"?/);
  assert.equal(existsSync(join(root, ".github", "mcp-security-scanner-requirements.txt")), true);
});
