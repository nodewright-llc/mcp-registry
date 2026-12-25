// Guard the Worker deploy workflow: main only, no pull requests, pinned
// actions, Cloudflare secrets, both Workers every time, and rollback checks.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const TOOL = ["wran", "gler"].join("");
const yml = readFileSync(new URL("../.github/workflows/deploy-workers.yml", import.meta.url), "utf8");
const statusToml = readFileSync(new URL("../status/wrangler.toml", import.meta.url), "utf8");

test("deploy workflow runs on main push and manual dispatch only", () => {
  const trigger = yml.split(/^permissions:/m)[0];
  assert.match(trigger, /push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(trigger, /workflow_dispatch:/);
  assert.doesNotMatch(trigger, /pull_request/);
  assert.doesNotMatch(yml, /pull_request_target/);
  assert.match(yml, /nodewright-llc\/mcp-registry/);
  assert.match(yml, /GITHUB_REF.*=.*"refs\/heads\/main"|\[ "\$\{GITHUB_REF\}" != "refs\/heads\/main" \]/);
  assert.doesNotMatch(yml, /tolower\(|tr '\[:upper:\]'/);
  assert.match(yml, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(yml, /actions:\s*write/);
});

test("deploy workflow tests, uses Cloudflare secrets, and does not publish npm", () => {
  assert.match(yml, /npm test/);
  assert.match(yml, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(yml, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.doesNotMatch(yml, /npm publish --/);
  assert.doesNotMatch(yml, /environment:\s*npm-publish/);
});

test("guards, pins, and deploy jobs wait for tests", () => {
  assert.match(yml, /deploy-mcp:[\s\S]*?needs:\s*\[guard,\s*test\]/);
  assert.match(yml, /deploy-status:[\s\S]*?needs:\s*\[guard,\s*test\]/);
  assert.match(yml, /WRANGLER_VERSION:\s*"4\.177\.0"/);
  assert.match(yml, /wrangler@\$\{WRANGLER_VERSION\}/);
  assert.doesNotMatch(yml, /wrangler@latest/);
  assert.match(yml, /git ls-remote/);
  assert.match(yml, /GITHUB_SHA.*main_sha|main_sha[\s\S]*GITHUB_SHA/);
  assert.doesNotMatch(yml, /worker-deploy-plan/);
  assert.doesNotMatch(yml, /rollback-hold/);
  assert.doesNotMatch(yml, /workers\/commit_sha/);
  assert.doesNotMatch(yml, /last_sha/);
});

test("every deploy ships both Workers and health-checks both", () => {
  assert.match(yml, /name: Deploy MCP Worker/);
  assert.match(yml, /name: Deploy status Worker/);
  assert.match(yml, /https:\/\/mcp\.nodewright\.com\/health/);
  assert.match(yml, /https:\/\/mcp\.nodewright\.com\/status\/about/);
  assert.match(yml, /network error/);
  assert.match(yml, /::error::/);
  assert.match(yml, /if code="\$\(curl /);
});

test("deploy workflow actions are pinned to commit SHAs", () => {
  const uses = [...yml.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 2);
  for (const use of uses) {
    assert.match(use, /@[0-9a-f]{40}$/, use);
  }
});

test("rollback requires an explicit worker, validates UUIDs, and is not replaced by a push", () => {
  assert.match(yml, /Rollback needs an explicit worker=mcp, worker=status, or worker=both/);
  assert.match(yml, /if \[ "\$\{WORKER\}" = "both" \] && \[ -n "\$\{VERSION_ID\}" \]/);
  assert.match(yml, /A version_id can roll back only one Worker/);
  assert.match(yml, /version_id must be a UUID or empty/);
  assert.match(yml, /\[0-9a-fA-F\]\{8\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{12\}/);
  assert.match(yml, /group:\s*rollback-workers/);
  assert.match(yml, /cancel-in-progress:\s*false/);
  assert.match(yml, /queue:\s*max/);
  assert.doesNotMatch(yml, /options:\s*\[changed,/);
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
