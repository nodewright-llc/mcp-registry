// The Cursor plugin mcp.json launches this package with npx. An unpinned
// package name can change between runs, so the pin must match package.json.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const mcp = JSON.parse(readFileSync(new URL("../mcp.json", import.meta.url), "utf8"));

test("mcp.json pins the npx package to the package.json version", () => {
  const server = mcp.mcpServers?.["mcp-registry"];
  assert.equal(server?.command, "npx");
  assert.deepEqual(server.args, ["-y", `nodewright-mcp-registry@${pkg.version}`]);
});
