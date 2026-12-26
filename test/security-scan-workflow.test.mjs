// Guard the PR-only security scan: pinned tools, local Worker only, no
// secrets, and no production host.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const yml = readFileSync(new URL("../.github/workflows/security-scan.yml", import.meta.url), "utf8");

test("security scan runs on pull requests only, with contents read and no secrets", () => {
  const trigger = yml.split(/^permissions:/m)[0];
  assert.match(trigger, /pull_request:/);
  assert.doesNotMatch(trigger, /push:/);
  assert.doesNotMatch(trigger, /workflow_dispatch:/);
  assert.doesNotMatch(yml, /pull_request_target/);
  assert.match(yml, /^permissions:\n  contents: read\n/m);
  assert.doesNotMatch(yml, /secrets\./);
  assert.doesNotMatch(yml, /^\s*security-events:/m);
});

test("security scan pins TraceLamp, the MCP scanner, Wrangler, and actions", () => {
  assert.match(yml, /TRACELAMP_VERSION:\s*"0\.2\.0"/);
  assert.match(yml, /TRACELAMP_SHA256: 7e55b27a06551063f54e4ceeeb53ee98c2c58e7cc7af27af161979cbabd3a840/);
  assert.match(yml, /RUNNER_TEMP\}\/tracelamp/);
  assert.match(yml, /extracting it here would overwrite this repo's README/);
  assert.match(yml, /MCP_SCANNER_SHA:\s*"308f353bfdf0827b5590fac4379dd3df34e46d18"/);
  assert.match(yml, /pip install --require-hashes -r \.github\/mcp-security-scanner-requirements\.txt/);
  assert.match(yml, /--no-deps --no-build-isolation "git\+https:\/\/github.com\/sidhpurwala-huzaifa\/mcp-security-scanner\.git@\$\{MCP_SCANNER_SHA\}"/);
  const requirements = readFileSync(new URL("../.github/mcp-security-scanner-requirements.txt", import.meta.url), "utf8");
  assert.match(requirements, /setuptools==84\.2\.1/);
  assert.match(requirements, /wheel==0\.48\.0/);
  assert.match(requirements, /packaging==26\.4/);
  assert.match(requirements, /--hash=sha256:ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2/);
  assert.doesNotMatch(yml, /pip install --upgrade pip/);
  assert.match(yml, /WRANGLER_VERSION:\s*"4\.177\.0"/);
  assert.match(yml, /wrangler@\$\{WRANGLER_VERSION\}/);
  const uses = [...yml.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 4);
  for (const use of uses) {
    assert.match(use, /@[0-9a-f]{40}$/, use);
  }
});

test("MCP scanner targets only the local Worker preview", () => {
  assert.match(yml, /MCP_SCAN_URL:\s*"http:\/\/127\.0\.0\.1:8787\/mcp"/);
  assert.match(yml, /wrangler dev --local --ip 127\.0\.0\.1 --port 8787/);
  assert.match(yml, /Refusing non-local scanner target/);
  assert.match(yml, /Refusing production scanner target/);
  assert.doesNotMatch(yml, /mcp\.nodewright\.com/);
  assert.doesNotMatch(yml, /--remote/);
  assert.match(yml, /node \.github\/check-mcp-scan-reports\.mjs mcp-scan-safe\.json mcp-scan-active\.json/);
  const checker = readFileSync(new URL("../.github/check-mcp-scan-reports.mjs", import.meta.url), "utf8");
  assert.match(checker, /scan ran 0 checks/);
  assert.match(checker, /never fingerprinted the Worker/);
  assert.match(checker, /BASE-01 status is \$\{base\.status\}, not pass/);
  assert.match(yml, /if: always\(\)/);
});

