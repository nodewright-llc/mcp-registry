import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { landingHtml } from "../remote/landing.mjs";
import { claudeStartResponse } from "../remote/claude-start.mjs";

// Verified on the live endpoint on 2026-12-30. This static check does not call
// the live registry; run the prompts live to catch later registry changes.
const KNOWN_NAMES = [
  "com.stripe/mcp",
  "com.cloudflare.mcp",
  "io.github.PagerDuty/pagerduty-mcp",
];

function identifiers(prompt) {
  return prompt
    .split(/\s+/)
    .map((word) => word.replace(/[.?!,]+$/, ""))
    .filter((word) => /^[A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.-]+/.test(word));
}

function check(prompt) {
  for (const name of identifiers(prompt)) {
    assert.ok(KNOWN_NAMES.includes(name), `unknown namespace or server "${name}" in prompt: ${prompt}`);
  }
}

function prompts(html, heading) {
  const start = html.indexOf(`<h2>${heading}</h2>`);
  assert.ok(start >= 0, heading);
  const list = html.slice(start).match(/<ul>([\s\S]*?)<\/ul>/);
  assert.ok(list, heading);
  return [...list[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1].replace(/<[^>]*>/g, ""));
}

test("home page and /claude example prompts use known-good namespaces", async () => {
  const home = prompts(landingHtml({ endpoint: "https://example.com/mcp", version: "1.0.0" }), "Example prompts");
  const claude = prompts(await claudeStartResponse(new Request("https://mcp.nodewright.com/claude")).text(), "Try it in under a minute");
  for (const p of [...home, ...claude]) check(p);
  assert.deepEqual(home.flatMap(identifiers), KNOWN_NAMES);
  assert.deepEqual(claude.flatMap(identifiers), ["com.stripe/mcp", "io.github.PagerDuty/pagerduty-mcp"]);
});

test("the namespace check rejects the old empty Cloudflare namespace", () => {
  assert.throws(() => check("List the latest MCP servers published under the com.cloudflare namespace."), /unknown namespace/);
  assert.throws(() => check("What versions of com.cloudflare/mcp have been published?"), /unknown namespace/);
});

test("README example prompts use known-good namespaces", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const lines = readme.split(/\r?\n/);
  const start = lines.indexOf("### Example prompts");
  assert.ok(start >= 0, "README Example prompts section");
  const list = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("#")) break;
    if (line.startsWith("- ")) list.push(line.slice(2).trim());
  }
  assert.equal(list.length, 4);
  for (const p of list) check(p);
  assert.deepEqual(list.flatMap(identifiers), KNOWN_NAMES);
});
