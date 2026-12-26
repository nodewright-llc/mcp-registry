// The Cursor plugin mcp.json launches this package with npx. The pin must be
// an exact published-style semver, no newer than package.json, and present in
// the checked-in published-versions list. package.json can be ahead of npm
// until Ryan publishes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const mcp = JSON.parse(readFileSync(new URL("../mcp.json", import.meta.url), "utf8"));
const published = JSON.parse(readFileSync(new URL("./fixtures/published-versions.json", import.meta.url), "utf8"));
const EXACT_PIN = /^nodewright-mcp-registry@(\d+)\.(\d+)\.(\d+)$/;
const UNPINNED_NPX = /npx(?: -y)? nodewright-mcp-registry(?!@\d+\.\d+\.\d+)/;
const EXAMPLE_FILES = [
  "../README.md",
  "../docs/PRODUCT.md",
  "../docs/analytics.md",
  "../remote/site-pages.mjs",
  "../mcp.json",
];

function parts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(match, `not an exact semver: ${version}`);
  return match.slice(1).map(Number);
}

function compareSemver(left, right) {
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

test("mcp.json pins npx to an exact published version no newer than package.json", () => {
  const server = mcp.mcpServers?.["nodewright-mcp-registry"];
  assert.equal(server?.command, "npx");
  assert.equal(server.args?.[0], "-y");
  const pin = EXACT_PIN.exec(server.args?.[1] || "");
  assert.ok(pin, `mcp.json must pin nodewright-mcp-registry@X.Y.Z, got ${server.args?.[1]}`);
  const pinned = pin.slice(1).join(".");
  assert.ok(
    compareSemver(pinned, pkg.version) <= 0,
    `mcp.json pin ${pinned} is newer than package.json ${pkg.version}`,
  );
  assert.ok(Array.isArray(published.versions) && published.versions.length > 0, "published versions list is empty");
  assert.ok(
    published.versions.includes(pinned),
    `mcp.json pin ${pinned} is not in test/fixtures/published-versions.json`,
  );
});

test("stdio install examples pin the published npm version", () => {
  for (const file of EXAMPLE_FILES) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(text, UNPINNED_NPX, `${file} has an unpinned npx nodewright-mcp-registry example`);
  }
});
