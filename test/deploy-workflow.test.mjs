// Guard the Worker deploy workflow: main only, no pull requests, pinned
// actions, Cloudflare secrets, last-deploy diffs, and the real bundle paths.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  MCP_WORKER_PATHS,
  STATUS_WORKER_PATHS,
  workersForFiles,
} from "../scripts/worker-deploy-plan.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOL = ["wran", "gler"].join("");
const yml = readFileSync(new URL("../.github/workflows/deploy-workers.yml", import.meta.url), "utf8");
const statusToml = readFileSync(new URL("../status/wrangler.toml", import.meta.url), "utf8");

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walkFiles(path, out);
    else out.push(relative(ROOT, path).split("\\").join("/"));
  }
  return out;
}

function localImports(file) {
  const text = readFileSync(join(ROOT, file), "utf8");
  const found = [];
  for (const match of text.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
    const resolved = relative(ROOT, join(ROOT, dirname(file), match[1])).split("\\").join("/");
    found.push(resolved);
  }
  return found;
}

function bundledFiles(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const next of localImports(file)) stack.push(next);
  }
  return [...seen];
}

test("deploy workflow runs on main push and manual dispatch only", () => {
  const trigger = yml.split(/^permissions:/m)[0];
  assert.match(trigger, /push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(trigger, /workflow_dispatch:/);
  assert.doesNotMatch(trigger, /pull_request/);
  assert.doesNotMatch(yml, /pull_request_target/);
  assert.match(yml, /nodewright-llc\/mcp-registry/);
  assert.match(yml, /refs\/heads\/main/);
  assert.match(yml, /permissions:\s*\n\s*contents:\s*read/);
});

test("deploy workflow tests, uses Cloudflare secrets, and does not publish npm", () => {
  assert.match(yml, /npm test/);
  assert.match(yml, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(yml, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.doesNotMatch(yml, /npm publish --/);
  assert.doesNotMatch(yml, /environment:\s*npm-publish/);
  assert.match(yml, /cancel-in-progress:\s*false/);
  assert.match(yml, /queue:\s*max/);
});

test("plan waits for tests, Wrangler stays pinned, and a stale SHA cannot deploy", () => {
  assert.match(yml, /plan:[\s\S]*?needs:\s*\[guard,\s*test\]/);
  assert.match(yml, /WRANGLER_VERSION:\s*"4\.177\.0"/);
  assert.match(yml, /wrangler@\$\{WRANGLER_VERSION\}/);
  assert.doesNotMatch(yml, /wrangler@latest/);
  assert.match(yml, /GITHUB_SHA.*main_sha|main_sha[\s\S]*GITHUB_SHA/);
  assert.match(yml, /git ls-remote/);
  assert.match(yml, /rollback-hold/);
  assert.match(yml, /attempt \$\{attempt\}\/5/);
  assert.match(yml, /::error::/);
});

test("deploy workflow actions are pinned to commit SHAs", () => {
  const uses = [...yml.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 2);
  for (const use of uses) {
    assert.match(use, /@[0-9a-f]{40}$/, use);
  }
});

test("push deploys diff each Worker against its last successful deploy", () => {
  assert.match(yml, /workers\/commit_sha/);
  assert.match(yml, /--tag "\$\{\{ github\.sha \}\}"/);
  assert.match(yml, /last_sha "\$MCP_WORKER"/);
  assert.match(yml, /last_sha "\$STATUS_WORKER"/);
  assert.doesNotMatch(yml, /github\.event\.before/);
  assert.doesNotMatch(yml, /<\s*<\(/);
  assert.match(yml, /git diff --name-only "\$sha" "\$GITHUB_SHA" > "\$out"/);
  assert.match(yml, /scripts\/worker-deploy-plan\.mjs/);
});

test("rollback rejects one version id for both Workers", () => {
  assert.match(yml, /if \[ "\$\{WORKER\}" = "both" \] && \[ -n "\$\{VERSION_ID\}" \]/);
  assert.match(yml, /A version_id can roll back only one Worker/);
});

test("deploy uses Wrangler CLI in the allowlisted workflow, not wrangler-action command", () => {
  assert.doesNotMatch(yml, /wrangler-action/);
  assert.match(yml, new RegExp(`${TOOL} deploy --keep-vars --autoconfig=false`));
  assert.match(yml, new RegExp(`${TOOL} rollback`));
});

test("status Worker config has the live D1 id, not the placeholder", () => {
  assert.equal(
    statusToml.match(/^database_id = "([^"]+)"$/m)?.[1],
    "7b14fd43-b950-4a98-982f-627ed9cf0e02",
  );
  assert.doesNotMatch(statusToml, /00000000-0000-0000-0000-000000000000/);
  assert.match(statusToml, /STATUS_CANARY_URLS = "https:\/\/mcp\.nodewright\.com\/mcp,/);
  assert.match(yml, /database_id = "7b14fd43-b950-4a98-982f-627ed9cf0e02"/);
});

test("Worker path lists match the files each Worker bundles", () => {
  assert.deepEqual(MCP_WORKER_PATHS, [
    "wrangler.toml",
    "package.json",
    "remote/",
    "lib/",
    "skills/",
  ]);
  assert.deepEqual(STATUS_WORKER_PATHS, [
    "status/",
    "lib/",
    "skills/",
    "package.json",
    "remote/community-install.mjs",
  ]);

  const mcpBundle = bundledFiles("remote/worker.mjs");
  const statusBundle = bundledFiles("status/worker.mjs");
  assert.ok(statusBundle.includes("remote/community-install.mjs"));
  assert.equal(workersForFiles(["remote/community-install.mjs"]).status, true);
  assert.equal(workersForFiles(["remote/community-install.mjs"]).mcp, true);
  assert.equal(workersForFiles(["status/src/html.mjs"]).status, true);
  assert.equal(workersForFiles(["status/src/html.mjs"]).mcp, false);
  assert.equal(workersForFiles(["docs/SECURITY.md"]).mcp, false);
  assert.equal(workersForFiles(["docs/SECURITY.md"]).status, false);
  assert.equal(workersForFiles(["lib/core.mjs"]).mcp, true);
  assert.equal(workersForFiles(["lib/core.mjs"]).status, true);

  for (const file of mcpBundle) {
    if (file === "package.json") continue;
    assert.equal(workersForFiles([file]).mcp, true, `MCP bundle path missed: ${file}`);
  }
  for (const file of statusBundle) {
    if (file === "package.json") continue;
    assert.equal(workersForFiles([file]).status, true, `status bundle path missed: ${file}`);
  }

  const skillFiles = walkFiles(join(ROOT, "skills"));
  assert.ok(skillFiles.includes("skills/mcp-registry/SKILL.md"));
});
