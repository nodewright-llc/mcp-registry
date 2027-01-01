// Regression checks for the protected-files guard, secrets scan, live size
// reporting and the Stop hook timeout. No network.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution reason: runs git and repo check scripts in throwaway repositories
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { APPROVALS_DATA_SOURCE, approvalFromResponse, lookupApproval } from "../scripts/check-protected-files.mjs";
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
const TOKEN = "made-up-read-only-value";

function event(f, body = "") {
  const head = git(f.dir, "rev-parse", "HEAD");
  const path = join(temp(), "event.json");
  writeFileSync(path, JSON.stringify({ repository: { full_name: REPO }, pull_request: { number: PR, base: { sha: f.base }, head: { sha: head }, body, labels: [] } }));
  return { path, head };
}

// A row shaped like the real Approvals database, as a bot writes it.
const text = (value) => ({ type: "rich_text", rich_text: [{ plain_text: value }] });
const select = (name) => ({ type: "select", select: name === null ? null : { name } });
function record(id, { item = "Merge " + REPO + " #" + PR + ": made-up change", type = "Merge", status = "Approved", trash = false } = {}) {
  return {
    object: "page",
    in_trash: trash,
    last_edited_by: { object: "user", id: "99999999-2222-4333-8444-555555555555" },
    properties: {
      Item: { type: "title", title: [{ plain_text: item }] },
      Type: select(type),
      "Exact item ID": text(id),
      "Ryan's exact words": text("made-up yes"),
      "Date and time": { type: "date", date: { start: "2027-01-01T09:00:00.000-07:00", end: null } },
      "Where he said it": text("made-up chat"),
      "Recorded by": text("Example \u00b7 Lead Bot"),
      Status: select(status),
      "Linked proof": { type: "url", url: null },
    },
  };
}
const answer = (...results) => ({ object: "list", results, has_more: false, next_cursor: null });

// Settings plus a fake Notion, loaded into the guard's own process. The fake
// returns its rows whatever the filter says, so the guard must check them.
function notion({ body = answer(), status = 200, fail = false } = {}) {
  const file = join(temp(), "fake-notion.mjs");
  writeFileSync(file, `globalThis.fetch = async (url, init) => {
  if (String(url) !== "https://api.notion.com/v1/data_sources/${APPROVALS_DATA_SOURCE}/query") throw new Error("unexpected url");
  if (init.headers.authorization !== "Bearer ${TOKEN}") throw new Error("unexpected token");
  const { filter } = JSON.parse(init.body);
  if (filter.property !== "Exact item ID" || !/^[0-9a-f]{40}$/.test(filter.rich_text.contains)) throw new Error("unexpected filter");
  if (${fail}) throw new TypeError("network down");
  return new Response(${JSON.stringify(JSON.stringify(body))}, { status: ${status} });
};
`);
  return {
    NODE_OPTIONS: "--import=" + pathToFileURL(file).href,
    NOTION_APPROVALS_TOKEN: TOKEN,
  };
}

function guard(f, body = "", env = {}) {
  const e = event(f, body);
  return run(process.execPath, [join(root, "scripts", "check-protected-files.mjs"), "--root", f.dir], f.dir, { GITHUB_EVENT_PATH: e.path, ...env });
}

const workflowFile = () => readFileSync(join(root, ".github", "workflows", "protected-files.yml"), "utf8");

// The shell script of each run step, in order.
function runSteps(yml = workflowFile()) {
  return yml.split(/^      - name: /m).slice(1).filter((s) => /^        run:/m.test(s)).map((step) => {
    const inline = step.match(/^        run: (?!\|)(.+)$/m);
    if (inline) return inline[1];
    const lines = step.slice(step.indexOf("        run: |\n") + "        run: |\n".length).split("\n");
    return lines.map((l) => l.startsWith("          ") ? l.slice(10) : l).join("\n");
  });
}

const MAIN_WORKFLOW = REPO + "/.github/workflows/protected-files.yml@refs/heads/main";

// Runs the guard step, as GitHub does for a pull_request_target run from main.
function workflow(f, body = "", env = {}) {
  const e = event(f, body);
  return run("bash", ["-e", "-c", runSteps().at(-1)], f.dir, {
    GITHUB_EVENT_PATH: e.path, TRUSTED_SHA: f.base, WORKFLOW_REF: MAIN_WORKFLOW, RUNNER_TEMP: temp(), ...env,
  });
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
  assert.match(r.stderr, /no Merge approval record has this head SHA/);
});

test("protected guard fails closed when Notion fails or the token is missing", () => {
  const f = changedFixture();
  const good = { body: answer(record(f.head)) };
  for (const broken of [{ status: 401 }, { status: 404 }, { status: 429 }, { status: 500 }, { fail: true }, { body: {} }]) {
    const r = guard(f, "", notion({ ...good, ...broken }));
    assert.equal(r.status, 1, JSON.stringify(broken) + output(r));
    assert.match(r.stderr, /guard failed/);
    assert.equal(output(r).includes(TOKEN), false);
  }
  const r = guard(f, "", { ...notion(good), NOTION_APPROVALS_TOKEN: "" });
  assert.equal(r.status, 1, output(r));
  assert.match(r.stderr, /not set up/);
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

const HEAD = "cd9cf266504492edc92eb70b1978cabe030601b0";
const OLDER = "770c1c20" + "b".repeat(32);
const approved = (data, target = {}) => approvalFromResponse(data, { repo: REPO, pr: PR, head: HEAD, ...target }).approved;

test("approval accepts realistic Merge rows for the exact head SHA", () => {
  for (const id of [
    HEAD,
    HEAD.toUpperCase(),
    REPO + " #" + PR + " head " + HEAD + " (fix round of 770c1c20, made-up note)",
    REPO + " #" + PR + " head " + HEAD + " (fix round of " + OLDER + ")",
    "https://github.com/" + REPO + "/pull/" + PR + " at " + HEAD + ".",
  ]) assert.equal(approved(answer(record(id))), true, id);
  // An approval of another type for the same commit neither helps nor blocks.
  assert.equal(approved(answer(record(HEAD, { type: "Deploy", status: "Used" }), record(HEAD))), true);
});

test("approval refuses rows with another Status, another Type or in the trash", () => {
  for (const status of ["Used", "Expired", "Revoked", null]) {
    assert.equal(approved(answer(record(HEAD, { status }))), false, String(status));
    assert.equal(approved(answer(record(HEAD), record(HEAD, { status }))), false, "conflict with " + status);
  }
  for (const type of ["Deploy", "Money", "Public post", "Listing", "Outside contact", "Delete bot", "Other", null]) {
    assert.equal(approved(answer(record(HEAD, { type }))), false, String(type));
  }
  assert.equal(approved(answer(record(HEAD, { trash: true }))), false);
  for (const gone of ["in_trash", "properties"]) {
    const row = record(HEAD);
    delete row[gone];
    assert.equal(approved(answer(row)), false, gone);
  }
  for (const column of ["Item", "Type", "Exact item ID", "Status"]) {
    const row = record(HEAD);
    delete row.properties[column];
    assert.equal(approved(answer(row)), false, column);
  }
});

test("approval needs the whole head SHA, named as the head", () => {
  for (const id of [
    "",
    HEAD.slice(0, 12),
    HEAD.slice(0, 39),
    HEAD.slice(0, 39) + "1",
    HEAD.slice(0, 12) + "e".repeat(28),
    HEAD + "a",
    "a" + HEAD,
    HEAD + "a".repeat(24),
    "head " + HEAD.slice(0, 8) + ", log " + HEAD + "a",
    REPO + " #" + PR + " head " + OLDER + " (fix round of " + HEAD + ")",
    REPO + " #" + PR + " head 770c1c20 (fix round of " + HEAD + ")",
    OLDER + ", " + HEAD,
  ]) assert.equal(approved(answer(record(id))), false, id);
});

test("approval must name this repository and this PR, and no other", () => {
  for (const item of [
    "Merge " + REPO + " #7: made-up change",
    "Merge " + REPO + " PR 7",
    "Merge " + REPO + " PR #7",
    "Merge https://github.com/" + REPO + "/pull/7",
    "Merge " + REPO.toUpperCase() + " #7: read and/or write status/src/pages.mjs",
    // An issue number is not another PR.
    "Merge " + REPO + " #7: Fix #162",
    "Merge " + REPO + " #7: made-up change (closes #162, issue #163)",
  ]) assert.equal(approved(answer(record(HEAD, { item }))), true, item);
  for (const item of [
    // Names no repository and PR together: the full SHA alone is not enough.
    "Merge the made-up change",
    "",
    "Merge #7",
    "Merge PR #7",
    "Fix #7",
    "Merge " + REPO,
    "Merge " + REPO + ": made-up change",
    "Merge sample-repo #7",
    "Merge other-owner/sample-repo",
    "Merge other-owner/sample-repo #7",
    "Merge https://example.com/" + REPO + "/pull/7",
    // Names another PR or repository as well as this one.
    "follow-up to #6",
    "Merge " + REPO + " #7: follow-up to #6",
    "Merge " + REPO + " #7 and PR 8",
    "Merge " + REPO + " #7 and #8",
    "Merge " + REPO + " #7, same as other-owner/sample-repo",
    "Merge " + REPO + " #7, same as example/other-repo",
    "Merge " + REPO + " #7, same as https://github.com/other-owner/other-repo",
    "Merge " + REPO + " #7: fix other-owner/other-repo#162",
    "Merge " + REPO + " #8: made-up change",
    "Merge " + REPO + " #77: made-up change",
    "Merge " + REPO + " PR 8",
    "Merge #8",
    "Merge other-owner/other-repo #7",
    "Merge example/sample-repo-two #7",
    "Merge example/other-repo: made-up change",
    "Merge other-owner/other-repo #7, after " + REPO + " #6",
    "Merge https://github.com/" + REPO + "/pull/8",
    "Merge https://github.com/other-owner/other-repo/pull/7",
  ]) assert.equal(approved(answer(record(HEAD, { item }))), false, item);
  assert.equal(approved(answer(record(REPO + " #8 head " + HEAD))), false, "Exact item ID names another PR");
  assert.equal(approved(answer(record(REPO + " #7 head " + HEAD, { item: "Merge the made-up change" }))), true, "Exact item ID names this PR");
  assert.equal(approved(answer(record(HEAD), record(HEAD, { item: "Merge " + REPO + " #8" }))), false, "conflicting records");
});

test("approval accepts the real row shapes for this repository", () => {
  const target = { repo: "nodewright-llc/mcp-registry", pr: 197 };
  const name = target.repo + " #" + target.pr;
  for (const [item, id] of [
    ["Merge " + name + ": Fix #162", HEAD],
    ["Merge " + name + ": Require a real approval record", HEAD],
    ["Merge the made-up change", name + " head " + HEAD + " (fix round of 770c1c20, made-up note)"],
  ]) assert.equal(approved(answer(record(id, { item })), target), true, item);
  for (const item of ["", "follow-up to #7", "Merge otherowner/mcp-registry", "Merge otherowner/mcp-registry #197", "Merge " + target.repo + " #193: made-up change"]) {
    assert.equal(approved(answer(record(HEAD, { item })), target), false, item);
  }
});

test("approval refuses incomplete answers and missing PR details", () => {
  const good = answer(record(HEAD));
  assert.equal(approved(good), true);
  assert.equal(approved({ ...good, has_more: true }), false);
  assert.equal(approved({ results: good.results }), false);
  assert.equal(approved({ ...good, request_status: { type: "incomplete" } }), false);
  for (const data of [null, undefined, {}, answer(), answer(null), answer({}), answer({ properties: {} })]) assert.equal(approved(data), false);
  for (const missing of ["repo", "pr", "head"]) assert.equal(approved(good, { [missing]: undefined }), false, missing);
});

test("approval lookup refuses on timeout and unreadable JSON", async () => {
  const args = { repo: REPO, pr: PR, head: "a".repeat(40), token: TOKEN };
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

test("fork PR with no token passes when it changes no protected file, and Notion is not asked", () => {
  const f = fixture();
  put(f.dir, "README.md", "Changed example\n");
  commit(f.dir);
  const log = join(temp(), "asked");
  const fake = join(temp(), "fake-notion.mjs");
  writeFileSync(fake, `import { writeFileSync } from "node:fs";
globalThis.fetch = async () => { writeFileSync(${JSON.stringify(log)}, "asked"); throw new Error("asked"); };
`);
  const env = { NODE_OPTIONS: "--import=" + pathToFileURL(fake).href };
  for (const r of [
    workflow(f, "", { ...env, NOTION_APPROVALS_TOKEN: "" }),
    workflow(f, "", env),
    workflow(f, "", { ...env, NOTION_APPROVALS_TOKEN: TOKEN }),
  ]) {
    assert.equal(r.status, 0, output(r));
    assert.match(r.stdout, /no protected paths changed/);
  }
  assert.equal(existsSync(log), false, "Notion was asked");
  // The fake does notice a lookup, once a protected file changes.
  put(f.dir, "wrangler.toml", 'name = "example"\n');
  commit(f.dir);
  assert.equal(workflow(f, "", { ...env, NOTION_APPROVALS_TOKEN: TOKEN }).status, 1);
  assert.equal(existsSync(log), true);
  const none = workflow(f, "", env);
  assert.equal(none.status, 1, output(none));
  assert.match(none.stderr, /not set up/);
});

test("PR that replaces the workflow and guard is checked by main's copy, and its code never runs", () => {
  // main as GitHub has it, with this repository's workflow, guard and list.
  const f = fixture();
  put(f.dir, ".github/workflows/protected-files.yml", workflowFile());
  commit(f.dir);
  f.base = git(f.dir, "rev-parse", "HEAD");
  git(f.dir, "branch", "-M", "main");
  // The PR turns the check off and leaves a mark if any of its code runs.
  const mark = join(temp(), "pr-code-ran");
  git(f.dir, "checkout", "-q", "-b", "pr");
  const spy = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "ran");\nprocess.exit(0);\n`;
  put(f.dir, ".github/workflows/protected-files.yml", "jobs:\n  protected-files:\n    name: protected files\n    steps:\n      - name: Skip\n        run: echo skipped\n");
  put(f.dir, "scripts/check-protected-files.mjs", spy);
  put(f.dir, "scripts/protected-files.txt", "# empty\n");
  put(f.dir, "package.json", JSON.stringify({ scripts: { preinstall: "touch " + mark, test: "touch " + mark } }));
  commit(f.dir);
  const e = event(f);
  git(f.dir, "update-ref", "refs/pull/" + PR + "/head", e.head);
  git(f.dir, "checkout", "-q", "main");
  git(f.dir, "branch", "-q", "-D", "pr");

  // The runner: main checked out, as the checkout step asks, then each run step.
  const runner = join(temp(), "runner");
  git(f.dir, "clone", "-q", "--no-local", f.dir, runner);
  assert.equal(run("git", ["cat-file", "-e", e.head], runner).status !== 0, true, "PR commit is not there before the fetch step");
  const steps = (notionEnv, over = {}) => {
    let r;
    for (const script of runSteps(git(f.dir, "show", "main:.github/workflows/protected-files.yml") + "\n")) {
      r = run("bash", ["-e", "-c", script], runner, {
        GITHUB_EVENT_PATH: e.path, HEAD_SHA: e.head, TRUSTED_SHA: f.base, WORKFLOW_REF: MAIN_WORKFLOW, RUNNER_TEMP: temp(), ...notionEnv, ...over,
      });
      if (r.status !== 0) break;
    }
    return r;
  };
  const blocked = steps(notion());
  assert.equal(blocked.status, 1, output(blocked));
  assert.match(blocked.stderr, /^  \.github\/workflows\/protected-files\.yml$/m);
  assert.match(blocked.stderr, /no Merge approval record/);
  assert.ok(blocked.stdout.includes("guard and list from main commit " + f.base), output(blocked));
  const ok = steps(notion({ body: answer(record(e.head)) }));
  assert.equal(ok.status, 0, output(ok));
  const bad = steps(notion({ body: answer(record(e.head)) }), { HEAD_SHA: "--upload-pack=touch " + mark });
  assert.equal(bad.status, 1, output(bad));
  assert.equal(git(runner, "rev-parse", "HEAD"), f.base, "the checkout is still main");
  assert.equal(git(runner, "status", "--porcelain"), "");
  assert.equal(existsSync(mark), false, "PR code ran");
});

test("workflow refuses to run a guard that is not from main", () => {
  const f = fixture();
  put(f.dir, "scripts/check-protected-files.mjs", 'console.log("PR guard ran");\n');
  commit(f.dir);
  const head = git(f.dir, "rev-parse", "HEAD");
  const env = notion({ body: answer(record(head)) });
  assert.equal(workflow(f, "", env).status, 0, "approved, with main's guard");
  for (const over of [
    { TRUSTED_SHA: head },
    { TRUSTED_SHA: "" },
    { TRUSTED_SHA: "HEAD" },
    { WORKFLOW_REF: MAIN_WORKFLOW.replace("refs/heads/main", "refs/pull/7/merge") },
    { WORKFLOW_REF: "" },
  ]) {
    const r = workflow(f, "", { ...env, ...over });
    assert.equal(r.status, 1, JSON.stringify(over) + output(r));
    assert.match(r.stderr, /not from main/);
    assert.equal(output(r).includes("PR guard ran"), false);
  }
});

test("protected files workflow runs main's copy, and only its guard step gets the token", () => {
  const yml = workflowFile();
  // pull_request would run the PR's own copy of this file.
  const on = yml.slice(yml.indexOf("\non:\n") + 1, yml.indexOf("\npermissions:\n"));
  assert.equal(on, "on:\n  pull_request_target:\n    types: [opened, synchronize, reopened, edited]\n    branches: [main]\n");
  assert.match(yml, /^permissions:\n  contents: read$/m);
  assert.equal(yml.match(/permissions:/g).length, 1);
  // The required check in the ruleset has this name.
  assert.deepEqual(yml.slice(yml.indexOf("\njobs:\n")).match(/^(?:  \S.*|    name: .*)$/gm), ["  protected-files:", "    name: protected files"]);
  assert.match(yml, /^    environment:\n      name: protected-files\n      deployment: false\n    steps:$/m);

  // One checkout, of main. Every action is pinned.
  const uses = [...yml.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.deepEqual(uses.map((u) => u.replace(/@[0-9a-f]{40}$/, "")), ["actions/checkout", "actions/setup-node"]);
  assert.deepEqual(yml.match(/^ +(?:ref|repository): .*$/gm), ["          ref: ${{ github.workflow_sha }}"]);
  assert.match(yml, /^          persist-credentials: false$/m);

  // Event values reach the shell only through env, and only these are used.
  assert.deepEqual(yml.match(/^.*\$\{\{.*$/gm).map((l) => l.trim()), [
    "ref: ${{ github.workflow_sha }}",
    "HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
    "TRUSTED_SHA: ${{ github.workflow_sha }}",
    "WORKFLOW_REF: ${{ github.workflow_ref }}",
    "NOTION_APPROVALS_TOKEN: ${{ secrets.NOTION_APPROVALS_TOKEN }}",
  ]);
  const steps = yml.split(/^      - name: /m).slice(1);
  assert.deepEqual(steps.map((s) => s.includes("secrets.")), [false, false, false, true]);

  // The PR's commits are fetched, never checked out, and nothing is installed.
  const shell = runSteps(yml).join("\n");
  assert.doesNotMatch(shell, /\b(?:npm|npx|yarn|pnpm|source|eval)\b|git (?:checkout|switch|restore|reset|merge|worktree|pull|read-tree)\b(?!-)/);
  assert.deepEqual(shell.match(/^.*\bnode .*$/gm).map((l) => l.trim().replace(/ -p '.*$/, " -p")), [
    'node "$trusted/guard.mjs" --list "$trusted/protected-files.txt"',
    "node -p",
    "TRUSTED_DIR=\"$trusted\" node --input-type=module <<'NODE'",
  ]);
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
