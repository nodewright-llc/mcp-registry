// The Cursor plugin mcp.json launches this package with npx. The pin must be
// an exact published-style semver, and it must not be newer than package.json
// because npm latest can lag the repo version until Ryan publishes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const mcp = JSON.parse(readFileSync(new URL("../mcp.json", import.meta.url), "utf8"));
const EXACT_PIN = /^nodewright-mcp-registry@(\d+)\.(\d+)\.(\d+)$/;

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

test("mcp.json pins npx to an exact version no newer than package.json", () => {
  const server = mcp.mcpServers?.["mcp-registry"];
  assert.equal(server?.command, "npx");
  assert.equal(server.args?.[0], "-y");
  const pin = EXACT_PIN.exec(server.args?.[1] || "");
  assert.ok(pin, `mcp.json must pin nodewright-mcp-registry@X.Y.Z, got ${server.args?.[1]}`);
  const pinned = pin.slice(1).join(".");
  assert.ok(
    compareSemver(pinned, pkg.version) <= 0,
    `mcp.json pin ${pinned} is newer than package.json ${pkg.version}`,
  );
});
