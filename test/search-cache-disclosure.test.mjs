import assert from "node:assert/strict";
import test from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";
import { DEFAULT_EDGE_TTL_SECONDS, DEFAULT_MEMORY_TTL_SECONDS } from "../remote/registry-cache.mjs";

async function page(path) {
  const response = await handleMcpHttp(new Request("https://mcp.nodewright.com" + path));
  assert.equal(response.status, 200, path);
  return response.text();
}

test("llms.txt and privacy state the maximum search cache reuse time", async () => {
  assert.ok(Number.isFinite(DEFAULT_MEMORY_TTL_SECONDS) && DEFAULT_MEMORY_TTL_SECONDS > 0);
  assert.ok(Number.isFinite(DEFAULT_EDGE_TTL_SECONDS) && DEFAULT_EDGE_TTL_SECONDS > 0);
  const minutes = (DEFAULT_MEMORY_TTL_SECONDS + DEFAULT_EDGE_TTL_SECONDS) / 60;
  const expected = `Search queries and their results can be reused from cache for up to about ${minutes} minutes.`;

  for (const path of ["/llms.txt", "/privacy"]) {
    const body = await page(path);
    assert.ok(body.includes(expected), path + " must say: " + expected);
    assert.doesNotMatch(body, /5-minute search-results cache/);
    assert.doesNotMatch(body, /Search queries and their results are kept in a cache for 5 minutes/);
  }
});
