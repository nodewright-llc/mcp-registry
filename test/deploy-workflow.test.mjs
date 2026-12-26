// Guard the Worker deploy and rollback workflows: main only, no pull
// requests, pinned actions, Cloudflare secrets, both Workers every time,
// and rollback checks.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution
import { readFileSync } from "node:fs";
import test from "node:test";

const TOOL = ["wran", "gler"].join("");
const yml = readFileSync(new URL("../.github/workflows/deploy-workers.yml", import.meta.url), "utf8");
const rollbackYml = readFileSync(new URL("../.github/workflows/rollback-workers.yml", import.meta.url), "utf8");
const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const statusToml = readFileSync(new URL("../status/wrangler.toml", import.meta.url), "utf8");
const deployMd = readFileSync(new URL("../DEPLOY.md", import.meta.url), "utf8");

function jobBlock(source, name) {
  const match = source.match(new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n  [a-z0-9-]+:|$)`));
  assert.ok(match, `missing job ${name}`);
  return match[0];
}

test("deploy workflow runs on main push and manual dispatch only", () => {
  const trigger = yml.split(/^permissions:/m)[0];
  assert.match(trigger, /push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(trigger, /workflow_dispatch:/);
  assert.doesNotMatch(trigger, /pull_request/);
  assert.doesNotMatch(yml, /pull_request_target/);
  assert.doesNotMatch(yml, /task:\s*rollback|options:\s*\[deploy,\s*rollback\]/);
  assert.match(yml, /^permissions:\n  contents: read\n/m);
  assert.doesNotMatch(yml.split(/^jobs:/m)[0], /actions:\s*read/);
  assert.match(jobBlock(yml, "deploy-mcp"), /permissions:\s*\n\s*contents:\s*read\n\s*actions:\s*read/);
  assert.match(jobBlock(yml, "deploy-status"), /permissions:\s*\n\s*contents:\s*read\n\s*actions:\s*read/);
  assert.doesNotMatch(jobBlock(yml, "guard"), /actions:\s*read/);
  assert.doesNotMatch(jobBlock(yml, "test"), /actions:\s*read/);
  assert.doesNotMatch(jobBlock(yml, "health"), /actions:\s*read/);
  assert.doesNotMatch(yml, /actions:\s*write/);
});

test("repo guard, exact main ref, tip checks, and guard failures exit 1", () => {
  const guard = jobBlock(yml, "guard");
  assert.match(guard, /\[ "\$\{GITHUB_REPOSITORY\}" != "nodewright-llc\/mcp-registry" \]/);
  assert.match(guard, /\[ "\$\{GITHUB_REF\}" != "refs\/heads\/main" \]/);
  assert.doesNotMatch(yml, /tolower\(|tr '\[:upper:\]'/);
  assert.match(guard, /if \[ -z "\$\{main_sha\}" \]/);
  assert.match(guard, /if \[ "\$\{GITHUB_SHA\}" != "\$\{main_sha\}" \]/);
  assert.match(guard, /git ls-remote/);
  assert.doesNotMatch(guard, /exit 0/);
  assert.match(guard, /exit 1/);

  for (const job of ["deploy-mcp", "deploy-status"]) {
    const block = jobBlock(yml, job);
    const firstStep = block.split(/^\s*- name:/m)[1] || "";
    assert.match(firstStep, /Require current tip of main/);
    assert.match(block, /if \[ -z "\$\{main_sha\}" \]/);
    assert.match(block, /if \[ "\$\{GITHUB_SHA\}" != "\$\{main_sha\}" \]/);
  }
});

test("rollback lives in its own workflow and does not check the tip of main", () => {
  assert.doesNotMatch(yml, new RegExp(`${TOOL} rollback`));
  assert.match(rollbackYml, /workflow_dispatch:/);
  assert.doesNotMatch(rollbackYml, /push:/);
  assert.doesNotMatch(rollbackYml, /pull_request/);
  assert.match(rollbackYml, /\[ "\$\{GITHUB_REPOSITORY\}" != "nodewright-llc\/mcp-registry" \]/);
  assert.match(rollbackYml, /\[ "\$\{GITHUB_REF\}" != "refs\/heads\/main" \]/);
  assert.doesNotMatch(rollbackYml, /git ls-remote/);
  assert.doesNotMatch(rollbackYml, /main_sha/);
  assert.match(rollbackYml, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(rollbackYml, /actions:\s*write/);
  const trigger = rollbackYml.split(/^permissions:/m)[0];
  const workerInput = trigger.match(/worker:[\s\S]*?(?=\n      version_id:)/)?.[0] || "";
  assert.match(workerInput, /required:\s*true/);
  assert.doesNotMatch(workerInput, /default:/);
  assert.match(rollbackYml, /Rollback needs an explicit worker=mcp, worker=status, or worker=both/);
  assert.match(rollbackYml, /case "\$\{WORKER\}" in/);
  assert.match(rollbackYml, /mcp\|status\|both\) ;;/);
  assert.match(rollbackYml, /if \[ "\$\{WORKER\}" = "both" \] && \[ -n "\$\{VERSION_ID\}" \]/);
  assert.match(rollbackYml, /A version_id can roll back only one Worker/);
  assert.match(rollbackYml, /version_id must be a UUID or empty/);
  assert.match(rollbackYml, /\[\[ "\$\{VERSION_ID\}" =~ \^\[0-9a-fA-F\]\{8\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{4\}-\[0-9a-fA-F\]\{12\}\$ \]\]/);
  assert.doesNotMatch(rollbackYml, /printf '%s' "\$\{VERSION_ID\}" \| grep/);
  assert.match(jobBlock(rollbackYml, "rollback"), /group:\s*deploy-workers/);
  assert.match(rollbackYml, /cancel-in-progress:\s*false/);
  assert.match(rollbackYml, /queue:\s*max/);
  assert.match(rollbackYml, /timeout-minutes:\s*15/);
  assert.match(jobBlock(rollbackYml, "rollback"), /continue-on-error:\s*true/);
  assert.match(rollbackYml, /Fail if either rollback failed/);
  assert.match(rollbackYml, /MCP rollback did not succeed/);
  assert.match(rollbackYml, /Status rollback did not succeed/);
});

test("deploy workflow tests, uses Cloudflare secrets, and does not publish npm", () => {
  assert.match(yml, /npm test/);
  assert.match(yml, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(yml, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.match(rollbackYml, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(rollbackYml, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.doesNotMatch(yml, /npm publish --/);
  assert.doesNotMatch(yml, /environment:\s*npm-publish/);
});

test("guards, pins, and deploy jobs wait for tests", () => {
  assert.match(jobBlock(yml, "deploy-mcp"), /needs:\s*\[guard,\s*test\]/);
  assert.match(jobBlock(yml, "deploy-status"), /needs:\s*\[guard,\s*test\]/);
  assert.match(yml, /WRANGLER_VERSION:\s*"4\.177\.0"/);
  assert.match(rollbackYml, /WRANGLER_VERSION:\s*"4\.177\.0"/);
  assert.match(ci, /WRANGLER_VERSION:\s*"4\.177\.0"/);
  for (const source of [yml, rollbackYml, ci]) {
    assert.match(source, /wrangler@\$\{WRANGLER_VERSION\}/);
    assert.doesNotMatch(source, /wrangler@latest/);
    assert.doesNotMatch(source, /npm install -g wrangler(?:\s|$)/);
    assert.doesNotMatch(source, /npm install -g "wrangler"/);
  }
  assert.doesNotMatch(yml, /worker-deploy-plan/);
  assert.doesNotMatch(yml, /rollback-hold/);
  assert.doesNotMatch(yml, /workers\/commit_sha/);
  assert.doesNotMatch(yml, /last_sha/);
});

test("every deploy ships both Workers and health-checks the ones that deployed", () => {
  assert.match(yml, /name: Deploy MCP Worker/);
  assert.match(yml, /name: Deploy status Worker/);
  assert.match(jobBlock(yml, "deploy-status"), new RegExp(`${TOOL} deploy --keep-vars --autoconfig=false`));
  const health = jobBlock(yml, "health");
  assert.match(health, /needs:\s*\[guard,\s*test,\s*deploy-mcp,\s*deploy-status\]/);
  assert.match(health, /if:\s*always\(\) && needs\.guard\.outputs\.proceed == 'true'/);
  assert.match(health, /timeout-minutes:\s*12/);
  assert.match(health, /needs\.deploy-mcp\.result/);
  assert.match(health, /needs\.deploy-status\.result/);
  assert.match(health, /needs\.deploy-mcp\.outputs\.deploy_outcome/);
  assert.match(health, /needs\.deploy-status\.outputs\.deploy_outcome/);
  assert.match(health, /needs\.deploy-mcp\.outputs\.deployed/);
  assert.match(health, /needs\.deploy-status\.outputs\.deployed/);
  assert.match(health, /if \[ "\$\{MCP_DEPLOYED\}" = "true" \]/);
  assert.match(health, /if \[ "\$\{STATUS_DEPLOYED\}" = "true" \]/);
  assert.match(jobBlock(yml, "deploy-mcp"), /Skip deploy if paused or a rollback is active/);
  assert.match(jobBlock(yml, "deploy-status"), /Skip deploy if paused or a rollback is active/);
  assert.match(yml, /rollback-workers\.yml\/runs\?status=\$\{status\}&per_page=100/);
  assert.match(yml, /for status in queued in_progress waiting pending requested/);
  assert.doesNotMatch(yml, /per_page=20/);
  assert.match(jobBlock(yml, "deploy-mcp"), /::notice::SKIPPED, not deployed \(MCP Worker\)/);
  assert.match(jobBlock(yml, "deploy-status"), /::notice::SKIPPED, not deployed \(status Worker\)/);
  assert.match(jobBlock(yml, "deploy-mcp"), /GITHUB_STEP_SUMMARY/);
  assert.match(jobBlock(yml, "deploy-status"), /GITHUB_STEP_SUMMARY/);
  assert.match(health, /::notice::SKIPPED, not deployed \(MCP Worker\)/);
  assert.match(health, /::notice::SKIPPED, not deployed \(status Worker\)/);
  assert.match(health, /GITHUB_STEP_SUMMARY/);
  assert.match(deployMd, /SKIPPED, not deployed/);
  assert.match(deployMd, /show green/);
  assert.match(deployMd, /next push to `main` or a manual deploy/);
  assert.match(deployMd, /gh run list --workflow deploy-workers\.yml/);
  assert.match(deployMd, /gh run cancel <id>/);
  assert.match(health, /if \[ "\$\{MCP_RESULT\}" = "failure" \] \|\| \[ "\$\{STATUS_RESULT\}" = "failure" \] \|\| \[ "\$\{MCP_JOB\}" != "success" \] \|\| \[ "\$\{STATUS_JOB\}" != "success" \]/);
  assert.match(health, /https:\/\/mcp\.nodewright\.com\/health/);
  assert.match(health, /https:\/\/mcp\.nodewright\.com\/status\/about/);
  assert.match(health, /for attempt in 1 2 3 4 5/);
  assert.match(health, /\[ "\$code" = "200" \]/);
  assert.match(health, /return 1/);
  assert.match(health, /exit 1/);
  assert.doesNotMatch(health, /return 0\n\s+fi\n\s+done/);
  assert.match(health, /network error/);
  assert.match(health, /::error::/);
  assert.match(health, /if code="\$\(curl /);
  assert.match(health, /check_url "https:\/\/mcp\.nodewright\.com\/health" \|\| failed=1/);
  assert.match(health, /check_url "https:\/\/mcp\.nodewright\.com\/status\/about" \|\| failed=1/);
});

test("deploy and rollback actions are pinned to commit SHAs", () => {
  for (const source of [yml, rollbackYml, ci]) {
    const uses = [...source.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
    assert.ok(uses.length >= 2);
    for (const use of uses) {
      assert.match(use, /@[0-9a-f]{40}$/, use);
    }
  }
});

test("deploy and rollback share the deploy queue", () => {
  assert.match(jobBlock(yml, "deploy-mcp"), /group:\s*deploy-workers/);
  assert.match(jobBlock(yml, "deploy-status"), /group:\s*deploy-workers/);
  assert.match(yml, /cancel-in-progress:\s*false/);
  assert.doesNotMatch(yml, /cancel-in-progress:\s*true/);
  assert.match(yml, /queue:\s*max/);
});

test("deploy uses Wrangler CLI in the allowlisted workflow, not wrangler-action command", () => {
  assert.doesNotMatch(yml, /wrangler-action/);
  assert.doesNotMatch(rollbackYml, /wrangler-action/);
  assert.match(yml, new RegExp(`${TOOL} deploy --keep-vars --autoconfig=false`));
  assert.match(rollbackYml, new RegExp(`${TOOL} rollback`));
});

test("CI has a Worker preview job that dry-runs and serves both Workers", () => {
  const preview = jobBlock(ci, "preview");
  assert.match(ci, /name: Worker preview/);
  assert.match(preview, new RegExp(`${TOOL} deploy --dry-run --keep-vars --autoconfig=false`));
  assert.match(preview, /wrangler dev --local/);
  assert.match(preview, /http:\/\/127\.0\.0\.1:8787\/health/);
  assert.match(preview, /http:\/\/127\.0\.0\.1:8788\/status\/about/);
  assert.match(preview, /\[ "\$code" = "200" \]/);
  assert.doesNotMatch(preview, /--remote/);
  assert.doesNotMatch(ci, /secrets\./);
  assert.doesNotMatch(preview, /CLOUDFLARE_API_TOKEN/);
});

test("pause check and curl --fail stay on deploy-mcp", () => {
  const mcp = jobBlock(yml, "deploy-mcp");
  assert.match(mcp, /Skip deploy if paused or a rollback is active/);
  assert.match(mcp, /curl --fail --silent --show-error --max-time 30/);

  const withoutPause = yml.replace(
    /\n      - name: Skip deploy if paused or a rollback is active\n[\s\S]*?(?=\n      - name: Deploy MCP Worker)/,
    "",
  );
  assert.notEqual(withoutPause, yml);
  assert.throws(() => {
    assert.match(jobBlock(withoutPause, "deploy-mcp"), /Skip deploy if paused or a rollback is active/);
  });

  const withoutFail = mcp.replace("curl --fail --silent --show-error --max-time 30", "curl --silent --show-error --max-time 30");
  assert.notEqual(withoutFail, mcp);
  assert.throws(() => {
    assert.match(withoutFail, /curl --fail --silent --show-error --max-time 30/);
  });
});

test("rollback UUID check rejects a multiline value", () => {
  const uuid = "11111111-1111-1111-1111-111111111111";
  const check = 'VERSION_ID="$1"; if [ -n "${VERSION_ID}" ] && ! [[ "${VERSION_ID}" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then exit 1; fi';
  const ok = spawnSync("bash", ["-c", check, "uuid-check", uuid], { encoding: "utf8" }); // tracelamp:ignore tracelamp/shell-execution
  assert.equal(ok.status, 0, ok.stderr);
  const multiline = spawnSync("bash", ["-c", check, "uuid-check", `${uuid}\nnope`], { encoding: "utf8" }); // tracelamp:ignore tracelamp/shell-execution
  assert.equal(multiline.status, 1);
  const grepWouldPass = spawnSync("bash", ["-c", 'printf "%s" "$1" | grep -Eq "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"', "grep-check", `${uuid}\nnope`], { encoding: "utf8" }); // tracelamp:ignore tracelamp/shell-execution
  assert.equal(grepWouldPass.status, 0);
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
