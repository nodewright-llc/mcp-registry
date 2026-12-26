// First-install docs and landing JSON use one client install name: the npm
// package name. The npm README's llms-install.md link must open a real file.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution
import { readFileSync } from "node:fs";
import test from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";
import { SERVER_NAME } from "../remote/landing.mjs";

const INSTALL_NAME = "nodewright-mcp-registry";
const GITHUB_LLMS = "https://github.com/nodewright-llc/mcp-registry/blob/main/llms-install.md";

function readRepo(name) {
  return readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
}

function packedFiles() {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], { // tracelamp:ignore tracelamp/shell-execution
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 30000,
    shell: process.platform === "win32",
  });
  return JSON.parse(out)[0].files.map((file) => file.path);
}

test("the install name is the npm package name", () => {
  const pkg = JSON.parse(readRepo("package.json"));
  assert.equal(pkg.name, INSTALL_NAME);
  assert.equal(SERVER_NAME, INSTALL_NAME);
});

test("README, llms-install.md, and hosted landing JSON use one install name", async () => {
  const readme = readRepo("README.md");
  const llms = readRepo("llms-install.md");
  const res = await handleMcpHttp(
    new Request("https://mcp.nodewright.com/", { headers: { accept: "application/json" } }),
  );
  const landing = await res.json();

  for (const [label, text] of [
    ["README.md", readme],
    ["llms-install.md", llms],
  ]) {
    assert.ok(text.includes(INSTALL_NAME), `${label} names ${INSTALL_NAME}`);
    assert.doesNotMatch(text, /"nodewright"\s*:/, `${label} does not use the short config key`);
    assert.doesNotMatch(text, /name=nodewright(?:&|$)/, `${label} does not use the short Cursor name`);
    assert.doesNotMatch(
      text,
      /claude mcp add --transport http nodewright /,
      `${label} does not use the short Claude Code name`,
    );
    assert.doesNotMatch(text, /"mcp-registry"\s*:/, `${label} does not use mcp-registry as the config key`);
    assert.doesNotMatch(
      text,
      /claude mcp add --transport http mcp-registry /,
      `${label} does not use mcp-registry as the Claude Code name`,
    );
  }

  assert.equal(landing.install.name, INSTALL_NAME);
  assert.match(landing.install.cursor, /name=nodewright-mcp-registry/);
  assert.match(landing.install.claudeCode, /nodewright-mcp-registry/);
  assert.doesNotMatch(JSON.stringify(landing.install), /"nodewright"/);
  assert.doesNotMatch(landing.install.claudeCode, / http nodewright /);
});

test("README does not claim published 0.4.0 already has --help or --version", () => {
  const readme = readRepo("README.md");
  assert.doesNotMatch(readme, /nodewright-mcp-registry@0\.4\.0 --help` prints/);
  assert.match(readme, /Published 0\.4\.0 waits silently/);
  assert.match(readme, /arrive in the next release/);
});

test("the README llms-install.md link opens a file that npm ships or GitHub hosts", () => {
  const readme = readRepo("README.md");
  const packed = packedFiles();
  const relative = /\[llms-install\.md\]\(llms-install\.md\)/.test(readme);
  const github = readme.includes(GITHUB_LLMS) || /\[llms-install\.md\]\(https:\/\/github\.com\/nodewright-llc\/mcp-registry\/(?:blob|raw)\/[^)]+llms-install\.md\)/.test(readme);
  assert.ok(relative || github, "README links llms-install.md");
  if (relative) {
    assert.ok(packed.includes("llms-install.md"), "relative README link requires llms-install.md in the npm package");
  }
});
