import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderOverview } from "../status/src/pages.mjs";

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

test("mcp-lock help explains the public probe limit", (t) => {
  // Capture stdout in a file because some sandboxes block child process pipes.
  const dir = mkdtempSync(join(tmpdir(), "mcp-lock-help-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "stdout");
  const fd = openSync(path, "w");
  try {
    execFileSync(process.execPath, ["mcp-lock/bin/mcp-lock.mjs", "--help"], {
      stdio: ["ignore", fd, "inherit"],
    });
  } finally {
    closeSync(fd);
  }
  const help = readFileSync(path, "utf8");
  checkScope(help.split("owner drift in CI.\n")[1]?.split("\n")[0] ?? "");
});

test("the mcp-lock README explains the public probe limit after the introduction", () => {
  const readme = readFileSync(new URL("../mcp-lock/README.md", import.meta.url), "utf8");
  checkScope(readme.split("\n\n")[2]);
});
