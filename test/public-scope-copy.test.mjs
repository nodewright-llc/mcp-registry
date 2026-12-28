// Shift-left check: /status, mcp-lock --help, and the mcp-lock README must say
// the checks cover public, no-sign-in remote MCP servers only, and must name
// the sign-in limit right after the benefit.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderOverview } from "../status/src/pages.mjs";
import { runCli } from "../mcp-lock/src/cli.mjs";

function checkScope(copy) {
  assert.match(copy, /public, no-sign-in remote MCP servers only/);
  assert.match(copy, /cannot be diffed from public probes/);
  assert.doesNotMatch(copy, /[\u2013\u2014]/);
}

test("the overview names the public probe limit immediately after the mcp-lock benefit", () => {
  const { html } = renderOverview({ servers: [], nowMs: Date.now() });
  const section = html.match(/<section [^>]*id="mcp-lock"[^>]*>.*?<\/section>/s)?.[0];
  assert.ok(section);
  const limit = section.match(/fails CI when a remote server quietly changes its tools, auth, or owner\. (It covers [^<]+)/);
  assert.ok(limit);
  checkScope(limit[1]);
});

test("mcp-lock help explains the public probe limit", async () => {
  const lines = [];
  const code = await runCli(["--help"], { stdout: (line) => lines.push(line), stderr: (line) => lines.push(line) });
  assert.equal(code, 0);
  const help = lines.join("\n");
  checkScope(help.split("owner drift in CI.\n")[1]?.split("\n")[0] ?? "");
});

test("the mcp-lock README explains the public probe limit after the introduction", () => {
  const readme = readFileSync(new URL("../mcp-lock/README.md", import.meta.url), "utf8");
  checkScope(readme.split("\n\n")[2]);
});
