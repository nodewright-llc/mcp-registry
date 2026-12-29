// Privacy wording that must stay on the public pages and in the README.
// The search cache sentences are covered by test/search-cache-disclosure.test.mjs.
// This file covers the analytics wording: totals only, never query text,
// user agents, IPs or client ids.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";

async function page(path) {
  const response = await handleMcpHttp(new Request("https://mcp.nodewright.com" + path));
  assert.equal(response.status, 200, path);
  return response.text();
}

const readme = () => readFileSync(new URL("../README.md", import.meta.url), "utf8");

test("privacy page says analytics holds totals only and never query text, user agents or IPs", async () => {
  const html = await page("/privacy");
  assert.ok(html.includes("one anonymous aggregate data point"));
  assert.ok(
    html.includes(
      "It does not contain search query text, server names, filter strings, IP addresses, request headers, the user agent, cookies, authentication tokens, session ids, or result contents.",
    ),
  );
});

test("llms.txt says new analytics records do not store search query text", async () => {
  const body = await page("/llms.txt");
  assert.ok(body.includes("New analytics records do not store search query text"));
});

test("README privacy says analytics does not record search query text, user agents or IPs", () => {
  const text = readme();
  assert.ok(
    text.includes(
      "It does not record search query text, server names, filter strings, IP addresses, request headers, the user agent, tokens or cookies, session ids, or result contents.",
    ),
  );
});
