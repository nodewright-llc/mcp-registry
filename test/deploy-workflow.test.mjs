// Guard the Worker deploy workflow: main only, no pull requests, pinned
// actions, Cloudflare secrets, and no npm publish.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const yml = readFileSync(new URL("../.github/workflows/deploy-workers.yml", import.meta.url), "utf8");
const statusToml = readFileSync(new URL("../status/wrangler.toml", import.meta.url), "utf8");

test("deploy workflow runs on main push and manual dispatch only", () => {
  const trigger = yml.split(/^permissions:/m)[0];
  assert.match(trigger, /push:\s*\n\s*branches:\s*\[main\]/);
  assert.match(trigger, /workflow_dispatch:/);
  assert.doesNotMatch(trigger, /pull_request/);
  assert.doesNotMatch(yml, /pull_request_target/);
  assert.match(yml, /nodewright-llc\/mcp-registry/);
  assert.match(yml, /refs\/heads\/main/);
});

test("deploy workflow tests, uses Cloudflare secrets, and does not publish npm", () => {
  assert.match(yml, /npm test/);
  assert.match(yml, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(yml, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.doesNotMatch(yml, /npm publish --/);
  assert.doesNotMatch(yml, /environment:\s*npm-publish/);
  assert.match(yml, /cancel-in-progress:\s*false/);
});

test("deploy workflow actions are pinned to commit SHAs", () => {
  const uses = [...yml.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 2);
  for (const use of uses) {
    assert.match(use, /@[0-9a-f]{40}$/, use);
  }
});

test("status Worker config has the live D1 id, not the placeholder", () => {
  assert.doesNotMatch(statusToml, /00000000-0000-0000-0000-000000000000/);
  assert.match(statusToml, /database_id = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/);
  assert.match(statusToml, /STATUS_CANARY_URLS = "https:\/\/mcp\.nodewright\.com\/mcp,/);
});
