// Regression checks for the protected-files guard, secrets scan, live size
// reporting and the Stop hook timeout. No network.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: runs git and repo check scripts in throwaway repositories
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { approvalFromResponse, lookupApproval } from "../scripts/check-protected-files.mjs";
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
  for (const key of Object.keys(clean)) if (key.startsWith("NOTION_")) delete clean[key];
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

const REPO = "example/sample-repo";
const PR = 7;
const APPROVER = "11111111-2222-4333-8444-555555555555";
const OTHER_USER = "99999999-2222-4333-8444-555555555555";
const SOURCE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TOKEN = "made-up-read-only-value";

function event(f, body = "") {
  const head = git(f.dir, "rev-parse", "HEAD");
  const path = join(temp(), "event.json");
  writeFileSync(path, JSON.stringify({ repository: { full_name: REPO }, pull_request: { number: PR, base: { sha: f.base }, head: { sha: head }, body, labels: [] } }));
  return { path, head };
}

const text = (value) => ({ type: "rich_text", rich_text: [{ plain_text: value }] });
function record(head, { repo = REPO, pr = PR, status = "Approved", editor = APPROVER, trash = false } = {}) {
  return {
    object: "page",
    in_trash: trash,
    last_edited_by: { object: "user", id: editor },
    properties: {
      Repository: text(repo),
      PR: { type: "number", number: pr },
      "Head SHA": text(head),
      Status: { type: "select", select: { name: status } },
    },
  };
}
const answer = (...results) => ({ object: "list", results, has_more: false, next_cursor: null });

// Settings plus a fake Notion, loaded into the guard's own process. The fake
// returns its rows whatever the filter says, so the guard must check them.
function notion({ body = answer(), status = 200, fail = false } = {}) {
  const file = join(temp(), "fake-notion.mjs");
  writeFileSync(file, `globalThis.fetch = async (url, init) => {
  if (String(url) !== "https://api.notion.com/v1/data_sources/${SOURCE.replaceAll("-", "")}/query") throw new Error("unexpected url");
  if (init.headers.authorization !== "Bearer ${TOKEN}") throw new Error("unexpected token");
  if (${fail}) throw new TypeError("network down");
  return new Response(${JSON.stringify(JSON.stringify(body))}, { status: ${status} });
};
`);
  return {
    NODE_OPTIONS: "--import=" + pathToFileURL(file).href,
    NOTION_APPROVALS_TOKEN: TOKEN,
    NOTION_APPROVALS_DATA_SOURCE_ID: SOURCE,
    NOTION_APPROVER_USER_ID: APPROVER,
  };
}

function guard(f, body = "", env = {}) {
  const e = event(f, body);
  return run(process.execPath, [join(root, "scripts", "check-protected-files.mjs"), "--root", f.dir], f.dir, { GITHUB_EVENT_PATH: e.path, ...env });
}

function workflow(f, body = "", env = {}) {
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
  return run("bash", ["-e", "-c", script], f.dir, { GITHUB_EVENT_PATH: e.path, BASE_REF: "main", RUNNER_TEMP: temp(), ...env });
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

test("protected guard fails when only the PR body claims approval", () => {
  const f = changedFixture();
  const body = "Summary\r\n" + approval(f.head, "wrangler.toml") + "\r\n";
  for (const env of [{}, notion()]) {
    const r = guard(f, body, env);
    assert.equal(r.status, 1, output(r));
    assert.match(r.stderr, /wrangler\.toml/);
  }
});

test("protected guard passes with Ryan's approval record for the exact head SHA", () => {
  const f = changedFixture();
  const r = guard(f, "", notion({ body: answer(record(f.head)) }));
  assert.equal(r.status, 0, output(r));
  assert.equal(output(r).includes(TOKEN), false);
});

test("protected guard fails when the approval is for a stale SHA", () => {
  const f = changedFixture();
  const env = notion({ body: answer(record(f.head)) });
  assert.equal(guard(f, "", env).status, 0);
  put(f.dir, "wrangler.toml", 'name = "changed-after-approval"\n');
  commit(f.dir);
  const r = guard(f, approval(f.head, "wrangler.toml"), env);
  assert.equal(r.status, 1, output(r));
  assert.match(r.stderr, /no approval record matches/);
});

test("protected guard fails closed when Notion fails or a setting is missing", () => {
  const f = changedFixture();
  const good = { body: answer(record(f.head)) };
  for (const broken of [{ status: 401 }, { status: 404 }, { status: 429 }, { status: 500 }, { fail: true }, { body: {} }]) {
    const r = guard(f, "", notion({ ...good, ...broken }));
    assert.equal(r.status, 1, JSON.stringify(broken) + output(r));
    assert.match(r.stderr, /guard failed/);
    assert.equal(output(r).includes(TOKEN), false);
  }
  for (const name of ["NOTION_APPROVALS_TOKEN", "NOTION_APPROVALS_DATA_SOURCE_ID", "NOTION_APPROVER_USER_ID"]) {
    const r = guard(f, "", { ...notion(good), [name]: "" });
    assert.equal(r.status, 1, name);
    assert.match(r.stderr, /not set up/);
  }
});

test("protected guard ignores a ryan-approved label", () => {
  const f = changedFixture();
  const e = event(f);
  const data = JSON.parse(readFileSync(e.path, "utf8"));
  data.pull_request.labels = [{ name: "ryan-approved" }];
  writeFileSync(e.path, JSON.stringify(data));
  const r = run(process.execPath, [join(root, "scripts", "check-protected-files.mjs"), "--root", f.dir], f.dir, { GITHUB_EVENT_PATH: e.path, ...notion() });
  assert.equal(r.status, 1, output(r));
});

test("approval records must match exactly, be Approved and be last edited by Ryan", () => {
  const head = "a".repeat(40);
  const want = { repo: REPO, pr: PR, head, approver: APPROVER };
  const ok = (data, target = want) => approvalFromResponse(data, target).approved;
  assert.equal(ok(answer(record(head))), true);
  assert.equal(ok(answer(record(head)), { ...want, approver: APPROVER.replaceAll("-", "").toUpperCase() }), true);
  const statusType = record(head);
  statusType.properties.Status = { type: "status", status: { name: "Approved" } };
  assert.equal(ok(answer(statusType)), true);

  for (const change of [{ repo: "example/other" }, { pr: 8 }, { status: "Pending" }, { status: "Rejected" }, { editor: OTHER_USER }, { trash: true }]) {
    assert.equal(ok(answer(record(head, change))), false, JSON.stringify(change));
  }
  assert.equal(ok(answer(record("b".repeat(40)))), false);
  assert.equal(ok(answer(record(head.slice(0, 7)))), false);
  const noEditor = record(head);
  delete noEditor.last_edited_by;
  assert.equal(ok(answer(noEditor)), false);
  const noTrashField = record(head);
  delete noTrashField.in_trash;
  assert.equal(ok(answer(noTrashField)), false);
  assert.equal(ok(answer(record(head), record(head, { status: "Rejected" }))), false, "conflicting records");
  assert.equal(ok({ ...answer(record(head)), has_more: true }), false);
  assert.equal(ok({ results: [record(head)] }), false);
  assert.equal(ok({ ...answer(record(head)), request_status: { type: "incomplete" } }), false);
  for (const data of [null, undefined, {}, answer(null), answer({}), answer({ properties: {} })]) assert.equal(ok(data), false);
  for (const missing of ["repo", "pr", "head", "approver"]) {
    assert.equal(ok(answer(record(head)), { ...want, [missing]: undefined }), false, missing);
  }
});

test("approval lookup refuses on timeout and unreadable JSON", async () => {
  const args = { repo: REPO, pr: PR, head: "a".repeat(40), token: TOKEN, dataSourceId: SOURCE, approver: APPROVER };
  const hang = (url, { signal }) => new Promise((_, reject) => {
    const keepAlive = setTimeout(() => reject(new Error("no timeout signal")), 5_000);
    signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(signal.reason); });
  });
  const slow = await lookupApproval({ ...args, fetchImpl: hang, timeoutMs: 20 });
  assert.equal(slow.approved, false);
  assert.match(slow.reason, /TimeoutError/);
  const garbled = await lookupApproval({ ...args, fetchImpl: async () => new Response("not json") });
  assert.equal(garbled.approved, false);
});

test("workflow runs the base branch guard and list when the PR weakens both", () => {
  const f = fixture();
  put(f.dir, "scripts/check-protected-files.mjs", "process.exit(0);\n");
  put(f.dir, "scripts/protected-files.txt", "# empty\n");
  put(f.dir, "wrangler.toml", 'name = "example"\n');
  commit(f.dir);
  const head = git(f.dir, "rev-parse", "HEAD");
  const r = workflow(f, approval(head, "scripts/check-protected-files.mjs, scripts/protected-files.txt, wrangler.toml"), notion());
  assert.equal(r.status, 1, output(r));
  assert.match(r.stderr, /wrangler\.toml/);
  const ok = workflow(f, "", notion({ body: answer(record(head)) }));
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
  const head = git(f.dir, "rev-parse", "HEAD");
  for (const body of ["", approval(head, "scripts/check-protected-files.mjs, wrangler.toml")]) {
    const r = workflow(f, body);
    assert.equal(r.status, 1, output(r));
    assert.match(r.stderr, /bootstrap failed/);
  }

  const safe = fixture({ withGuard: false });
  put(safe.dir, "README.md", "Changed example\n");
  commit(safe.dir);
  const pass = workflow(safe);
  assert.equal(pass.status, 0, output(pass));
});

test("protected files workflow reruns on PR edits and passes the Notion settings to the guard", () => {
  const yml = readFileSync(join(root, ".github", "workflows", "protected-files.yml"), "utf8");
  assert.match(yml, /^  pull_request:\n    types: \[opened, synchronize, reopened, edited\]$/m);
  assert.match(yml, /^permissions:\n  contents: read$/m);
  for (const line of [
    "NOTION_APPROVALS_TOKEN: ${{ secrets.NOTION_APPROVALS_TOKEN }}",
    "NOTION_APPROVALS_DATA_SOURCE_ID: ${{ vars.NOTION_APPROVALS_DATA_SOURCE_ID }}",
    "NOTION_APPROVER_USER_ID: ${{ vars.NOTION_APPROVER_USER_ID }}",
  ]) assert.ok(yml.includes("          " + line + "\n"), line);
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
