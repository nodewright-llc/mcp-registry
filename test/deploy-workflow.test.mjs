// Guard the Worker deploy workflow: main only, no pull requests, pinned
// actions, Cloudflare secrets, both Workers every time, and rollback checks.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const TOOL = ["wran", "gler"].join("");
const yml = readFileSync(new URL("../.github/workflows/deploy-workers.yml", import.meta.url), "utf8");
const statusToml = readFileSync(new URL("../status/wrangler.toml", import.meta.url), "utf8");

function jobBlock(name) {
  const match = yml.match(new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n  [a-z0-9-]+:|$)`));
  assert.ok(match, `missing job ${name}`);
  return match[0];
}

test("deploy workflow runs on main push and manual dispatch only", () => {
  const trigger = yml.split(/^permissions:/m)[0];
  assert.match(trigger, /push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(trigger, /workflow_dispatch:/);
  assert.doesNotMatch(trigger, /pull_request/);
  assert.doesNotMatch(yml, /pull_request_target/);
  assert.match(yml, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(yml, /actions:\s*write/);
});

test("repo guard, exact main ref, tip checks, and guard failures exit 1", () => {
  const guard = jobBlock("guard");
  assert.match(guard, /GITHUB_REPOSITORY.*=.*"nodewright-llc\/mcp-registry"|\[ "\$\{GITHUB_REPOSITORY\}" != "nodewright-llc\/mcp-registry" \]/);
  assert.match(guard, /\[ "\$\{GITHUB_REF\}" != "refs\/heads\/main" \]/);
  assert.doesNotMatch(yml, /tolower\(|tr '\[:upper:\]'/);
  assert.match(guard, /if \[ -z "\$\{main_sha\}" \]/);
  assert.match(guard, /if \[ "\$\{GITHUB_SHA\}" != "\$\{main_sha\}" \]/);
  assert.match(guard, /git ls-remote/);
  assert.doesNotMatch(guard, /exit 0/);
  assert.match(guard, /exit 1/);

  for (const job of ["deploy-mcp", "deploy-status"]) {
    const block = jobBlock(job);
    const firstStep = block.split(/^\s*- name:/m)[1] || "";
    assert.match(firstStep, /Require current tip of main/);
    assert.match(block, /if \[ -z "\$\{main_sha\}" \]/);
    assert.match(block, /if \[ "\$\{GITHUB_SHA\}" != "\$\{main_sha\}" \]/);
  }

  const rollback = jobBlock("rollback");
  assert.doesNotMatch(rollback, /git ls-remote/);
  assert.doesNotMatch(rollback, /main_sha/);
});

test("deploy workflow tests, uses Cloudflare secrets, and does not publish npm", () => {
  assert.match(yml, /npm test/);
  assert.match(yml, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(yml, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.doesNotMatch(yml, /npm publish --/);
  assert.doesNotMatch(yml, /environment:\s*npm-publish/);
});

test("guards, pins, and deploy jobs wait for tests", () => {
  assert.match(jobBlock("deploy-mcp"), /needs:\s*\[guard,\s*test\]/);
  assert.match(jobBlock("deploy-status"), /needs:\s*\[guard,\s*test\]/);
  assert.match(yml, /WRANGLER_VERSION:\s*"4\.177\.0"/);
  assert.match(yml, /wrangler@\$\{WRANGLER_VERSION\}/);
  assert.doesNotMatch(yml, /wrangler@latest/);
  assert.doesNotMatch(yml, /worker-deploy-plan/);
  assert.doesNotMatch(yml, /rollback-hold/);
  assert.doesNotMatch(yml, /workers\/commit_sha/);
  assert.doesNotMatch(yml, /last_sha/);
});

test("every deploy ships both Workers and health-checks the ones that deployed", () => {
  assert.match(yml, /name: Deploy MCP Worker/);
  assert.match(yml, /name: Deploy status Worker/);
  assert.match(jobBlock("deploy-status"), new RegExp(`${TOOL} deploy --keep-vars --autoconfig=false`));
  const health = jobBlock("health");
  assert.match(health, /needs:\s*\[guard,\s*test,\s*deploy-mcp,\s*deploy-status\]/);
  assert.match(health, /if:\s*always\(\)/);
  assert.match(health, /needs\.deploy-mcp\.result/);
  assert.match(health, /needs\.deploy-status\.result/);
  assert.match(health, /https:\/\/mcp\.nodewright\.com\/health/);
  assert.match(health, /https:\/\/mcp\.nodewright\.com\/status\/about/);
  assert.match(health, /for attempt in 1 2 3 4 5/);
  assert.match(health, /\[ "\$code" = "200" \]/);
  assert.match(health, /network error/);
  assert.match(health, /::error::/);
  assert.match(health, /if code="\$\(curl /);
  assert.match(health, /check_url "https:\/\/mcp\.nodewright\.com\/health" \|\| failed=1/);
  assert.match(health, /check_url "https:\/\/mcp\.nodewright\.com\/status\/about" \|\| failed=1/);
});

test("deploy workflow actions are pinned to commit SHAs", () => {
  const uses = [...yml.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 2);
  for (const use of uses) {
    assert.match(use, /@[0-9a-f]{40}$/, use);
  }
});

test("rollback requires an explicit worker, validates UUIDs, and shares the deploy queue", () => {
  const trigger = yml.split(/^permissions:/m)[0];
  const workerInput = trigger.match(/worker:[\s\S]*?(?=\n      version_id:)/)?.[0] || "";
  assert.match(workerInput, /required:\s*true/);
  assert.doesNotMatch(workerInput, /default:/);
  assert.match(yml, /Rollback needs an explicit worker=mcp, worker=status, or worker=both/);
  assert.match(yml, /case "\$\{WORKER\}" in/);
  assert.match(yml, /mcp\|status\|both\) ;;/);
  assert.match(yml, /if \[ "\$\{WORKER\}" = "both" \] && \[ -n "\$\{VERSION_ID\}" \]/);
  assert.match(yml, /A version_id can roll back only one Worker/);
  assert.match(yml, /version_id must be a UUID or empty/);
  assert.match(yml, /\[0-9a-fA-F\]\{8\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{12\}/);
  assert.match(jobBlock("deploy-mcp"), /group:\s*deploy-workers/);
  assert.match(jobBlock("deploy-status"), /group:\s*deploy-workers/);
  assert.match(jobBlock("rollback"), /group:\s*deploy-workers/);
  assert.doesNotMatch(yml, /group:\s*rollback-workers/);
  assert.match(yml, /cancel-in-progress:\s*false/);
  assert.doesNotMatch(yml, /cancel-in-progress:\s*true/);
  assert.match(yml, /queue:\s*max/);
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
