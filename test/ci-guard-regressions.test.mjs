// Regression checks for the protected-files guard, secrets scan, live size
// reporting and the Stop hook timeout. No network.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: runs git and repo check scripts in throwaway repositories
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { checkSecrets } from "../scripts/check-secrets.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function temp() {
  const d = mkdtempSync(join(tmpdir(), "ci-guard-"));
  dirs.push(d);
  return d;
}

function run(cmd, args, cwd, env = {}) {
  const clean = { ...process.env };
  delete clean.GITHUB_EVENT_PATH;
  delete clean.NODE_TEST_CONTEXT;
  // Use Git's default quoting, as on a fresh runner.
  for (const key of Object.keys(clean)) if (key.startsWith("GIT_CONFIG")) delete clean[key];
  return spawnSync(cmd, args, { cwd, env: { ...clean, ...env }, encoding: "utf8", timeout: 60_000 }); // tracelamp:ignore tracelamp/shell-execution reason: test helper with argument arrays, no shell unless the test runs the workflow script
}

function git(dir, ...args) {
  const r = run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], dir);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function put(dir, path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}

function fixture({ withGuard = true } = {}) {
  const dir = temp();
  git(dir, "init", "-q");
  put(dir, "remote/site-pages.mjs", "export const pages = 'made-up privacy and terms text';\n".repeat(5));
  put(dir, "README.md", "Example\n");
  if (withGuard) {
    mkdirSync(join(dir, "scripts"));
    for (const f of ["check-protected-files.mjs", "protected-files.txt"]) {
      copyFileSync(join(root, "scripts", f), join(dir, "scripts", f));
    }
  }
  commit(dir);
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/remotes/origin/main", base);
  return { dir, base };
}

function commit(dir) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "change");
}

function event(f, body = "") {
  const head = git(f.dir, "rev-parse", "HEAD");
  const path = join(temp(), "event.json");
  writeFileSync(path, JSON.stringify({ pull_request: { base: { sha: f.base }, head: { sha: head }, body, labels: [] } }));
  return { path, head };
}

function guard(f, body = "") {
  const e = event(f, body);
  const r = run(process.execPath, [join(root, "scripts", "check-protected-files.mjs"), "--root", f.dir], f.dir, { GITHUB_EVENT_PATH: e.path });
  return r;
}

function workflow(f, body = "") {
  const yml = readFileSync(join(root, ".github", "workflows", "protected-files.yml"), "utf8");
  const steps = yml.split(/^      - name: /m);
  const step = steps.find((s) => /^        run:/m.test(s));
  assert.ok(step, "workflow has a run step");
  let script;
  const inline = step.match(/^        run: (?!\|)(.+)$/m);
  if (inline) script = inline[1];
  else {
    const lines = step.slice(step.indexOf("        run: |\n") + "        run: |\n".length).split("\n");
    script = lines.map((l) => l.startsWith("          ") ? l.slice(10) : l).join("\n");
  }
  const e = event(f, body);
  return run("bash", ["-e", "-c", script], f.dir, { GITHUB_EVENT_PATH: e.path, BASE_REF: "main", RUNNER_TEMP: temp() });
}

const approval = (sha, files) => "Protected files OK'd by Ryan on " + sha + ": " + files;
const output = (r) => r.stdout + r.stderr;

test("protected guard catches a renamed protected file", () => {
  const f = fixture();
  git(f.dir, "config", "diff.renames", "true");
  git(f.dir, "mv", "remote/site-pages.mjs", "remote/moved-pages.mjs");
  commit(f.dir);
  const r = guard(f);
  assert.equal(r.status, 1, output(r));
  assert.match(r.stderr, /remote\/site-pages\.mjs/);
  const local = run(process.execPath, [join(root, "scripts", "check-protected-files.mjs"), "--root", f.dir, "--base", f.base], f.dir);
  assert.equal(local.status, 1, output(local));
  assert.match(local.stderr, /remote\/site-pages\.mjs/);
});

test("protected guard catches a non-ASCII protected filename", () => {
  const f = fixture();
  git(f.dir, "config", "core.quotepath", "true");
  const name = "status/migrations/0099-caf\u00e9.sql";
  put(f.dir, name, "select 1;\n");
  commit(f.dir);
  const r = guard(f);
  assert.equal(r.status, 1, output(r));
  assert.ok(r.stderr.includes(name), output(r));
  const local = run(process.execPath, [join(root, "scripts", "check-protected-files.mjs"), "--root", f.dir, "--base", f.base], f.dir);
  assert.equal(local.status, 1, output(local));
});

function changedFixture(withGuard = true) {
  const f = fixture({ withGuard });
  put(f.dir, "wrangler.toml", 'name = "example"\n');
  commit(f.dir);
  return { ...f, head: git(f.dir, "rev-parse", "HEAD") };
}

test("protected guard passes when the PR body approves the current head SHA", () => {
  const f = changedFixture();
  const r = guard(f, "Summary\r\n" + approval(f.head, "wrangler.toml") + "\r\n");
  assert.equal(r.status, 0, output(r));
});

test("protected guard fails when the approval is for a stale SHA", () => {
  const f = changedFixture();
  const approved = approval(f.head, "wrangler.toml");
  assert.equal(guard(f, approved).status, 0);
  put(f.dir, "wrangler.toml", 'name = "changed-after-approval"\n');
  commit(f.dir);
  const r = guard(f, approved);
  assert.equal(r.status, 1, output(r));
});

test("protected guard fails when the approval line is missing or names another file", () => {
  const f = changedFixture();
  assert.equal(guard(f, "").status, 1);
  assert.equal(guard(f, approval(f.head, "remote/site-pages.mjs")).status, 1);
  const e = event(f);
  const data = JSON.parse(readFileSync(e.path, "utf8"));
  data.pull_request.labels = [{ name: "ryan-approved" }];
  writeFileSync(e.path, JSON.stringify(data));
  const r = run(process.execPath, [join(root, "scripts", "check-protected-files.mjs"), "--root", f.dir], f.dir, { GITHUB_EVENT_PATH: e.path });
  assert.equal(r.status, 1, output(r));
});

test("workflow runs the base branch guard and list when the PR weakens both", () => {
  const f = fixture();
  put(f.dir, "scripts/check-protected-files.mjs", "process.exit(0);\n");
  put(f.dir, "scripts/protected-files.txt", "# empty\n");
  put(f.dir, "wrangler.toml", 'name = "example"\n');
  commit(f.dir);
  const r = workflow(f);
  assert.equal(r.status, 1, output(r));
  assert.match(r.stderr, /wrangler\.toml/);
  const head = git(f.dir, "rev-parse", "HEAD");
  const ok = workflow(f, approval(head, "scripts/check-protected-files.mjs, scripts/protected-files.txt, wrangler.toml"));
  assert.equal(ok.status, 0, output(ok));
});

test("workflow passes a PR that changes no protected files", () => {
  const f = fixture();
  put(f.dir, "README.md", "Changed example\n");
  commit(f.dir);
  const r = workflow(f);
  assert.equal(r.status, 0, output(r));
});

test("workflow bootstrap fails closed when the base has no guard", () => {
  const f = changedFixture(false);
  put(f.dir, "scripts/check-protected-files.mjs", "process.exit(0);\n");
  commit(f.dir);
  const r = workflow(f);
  assert.equal(r.status, 1, output(r));
  assert.match(r.stderr, /bootstrap failed/);
  const head = git(f.dir, "rev-parse", "HEAD");
  const ok = workflow(f, approval(head, "scripts/check-protected-files.mjs, wrangler.toml"));
  assert.equal(ok.status, 0, output(ok));

  const safe = fixture({ withGuard: false });
  put(safe.dir, "README.md", "Changed example\n");
  commit(safe.dir);
  const pass = workflow(safe);
  assert.equal(pass.status, 0, output(pass));
});

test("protected files workflow reruns when the PR body is edited", () => {
  const yml = readFileSync(join(root, ".github", "workflows", "protected-files.yml"), "utf8");
  assert.match(yml, /^  pull_request:\n    types: \[opened, synchronize, reopened, edited\]$/m);
  assert.match(yml, /^permissions:\n  contents: read$/m);
});

test("fake secret fixture is built at runtime and no secrets allowlist is committed", () => {
  assert.equal(existsSync(join(root, "scripts", "secrets-allowlist.txt")), false);
  const source = readFileSync(join(root, "test", "mcp-lock.test.mjs"), "utf8");
  assert.equal(/(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/.test(source), false);
  assert.deepEqual(checkSecrets(root), []);
});

test("secrets allowlist matches whole values only", () => {
  const dir = temp();
  git(dir, "init", "-q");
  const prefix = ["sk", "live"].join("_") + "_";
  const fake = prefix + "abc123" + "def456ghi789";
  put(dir, "scripts/secrets-allowlist.txt", "example.txt: " + prefix + "abc123\n");
  put(dir, "example.txt", fake + "\n");
  git(dir, "add", "-A");
  assert.deepEqual(checkSecrets(dir), ["example.txt:1: Stripe secret or restricted key"]);
  put(dir, "scripts/secrets-allowlist.txt", "example.txt: " + fake + "\n" + "scripts/secrets-allowlist.txt: " + fake + "\n");
  assert.deepEqual(checkSecrets(dir), []);
});

test("Stop hook stops its tests before Claude Code times out the hook", () => {
  const hook = readFileSync(join(root, "scripts", "claude-stop-tests.mjs"), "utf8");
  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
  const m = hook.match(/timeout:\s*([0-9_]+)/);
  assert.ok(m);
  const inner = Number(m[1].replaceAll("_", ""));
  const outer = settings.hooks.Stop[0].hooks[0].timeout * 1000;
  assert.ok(inner > 0 && inner < outer, "inner " + inner + " ms, outer " + outer + " ms");
});

test("Stop hook reports why npm could not start", () => {
  const dir = temp();
  const r = spawnSync(process.execPath, [join(root, "scripts", "claude-stop-tests.mjs")], { // tracelamp:ignore tracelamp/shell-execution reason: runs the Stop hook with node and an empty PATH to show a spawn error
    cwd: dir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, PATH: dir },
    input: JSON.stringify({ stop_hook_active: false }),
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(r.status, 2, output(r));
  assert.match(r.stderr, /Could not finish npm test:/);
});

test("failed live size check opens one issue and then updates it", async () => {
  const file = join(root, "scripts", "report-live-status-size.mjs");
  assert.ok(existsSync(file), "live size failure reporter exists");
  const { reportFailure, ISSUE_TITLE } = await import(pathToFileURL(file).href);
  const issues = [{ number: 1, title: ISSUE_TITLE, user: { login: "someone" } }];
  const calls = [];
  const fakeFetch = async (url, options) => {
    const u = new URL(url);
    calls.push(options.method + " " + u.pathname);
    let data;
    if (options.method === "GET") data = issues.filter((i) => i.user.login === "github-actions[bot]");
    else if (options.method === "POST") {
      data = { number: 2, ...JSON.parse(options.body), user: { login: "github-actions[bot]" } };
      issues.push(data);
    } else {
      data = issues.find((i) => u.pathname.endsWith("/" + i.number));
      Object.assign(data, JSON.parse(options.body));
    }
    return { ok: true, status: 200, json: async () => data };
  };
  const args = { repo: "example/repo", token: "made-up", message: "Live /status: 46000 bytes", runUrl: "https://example.com/run/1", fetchImpl: fakeFetch };
  assert.deepEqual(await reportFailure(args), { action: "created", number: 2 });
  assert.deepEqual(await reportFailure({ ...args, message: "Live /status: 47000 bytes" }), { action: "updated", number: 2 });
  assert.equal(calls.filter((c) => c.startsWith("POST")).length, 1);
  assert.match(issues[1].body, /47000 bytes/);
  assert.equal(issues[0].body, undefined);
  await assert.rejects(reportFailure({ ...args, fetchImpl: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
});

test("live size workflow reports failures with an issues-only token", () => {
  const yml = readFileSync(join(root, ".github", "workflows", "live-status-size.yml"), "utf8");
  assert.match(yml, /^  report-failure:$/m);
  const job = yml.slice(yml.indexOf("  report-failure:"));
  assert.match(job, /^    permissions:\n      issues: write\n    steps:/m);
  assert.match(job, /needs\.live-status-size\.outputs\.failed == 'failure'/);
  assert.match(job, /node scripts\/report-live-status-size\.mjs/);
  assert.equal((yml.match(/issues: write/g) || []).length, 1);
});
