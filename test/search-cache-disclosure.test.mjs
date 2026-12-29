import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";
import {
  DEFAULT_EDGE_TTL_SECONDS,
  DEFAULT_MEMORY_TTL_SECONDS,
  createRegistryCache,
  createSearchResultCache,
} from "../remote/registry-cache.mjs";
import { executeToolCall } from "../server.mjs";

// Both caches use the same exported TTLs. A finished search result can be
// built from the registry response cache just before that entry expires.
const ENTRY_MINUTES = Math.ceil((DEFAULT_MEMORY_TTL_SECONDS + DEFAULT_EDGE_TTL_SECONDS) / 60);
const MAX_MINUTES = Math.ceil(2 * (DEFAULT_MEMORY_TTL_SECONDS + DEFAULT_EDGE_TTL_SECONDS) / 60);

async function page(path) {
  const response = await handleMcpHttp(new Request("https://mcp.nodewright.com" + path));
  assert.equal(response.status, 200, path);
  return response.text();
}

function publishedMinutes(body, path) {
  const entry = body.match(/Each search cache entry can be reused for up to about (\d+) minutes\./);
  const result = body.match(
    /Results built from cached registry data can be reused for up to about (\d+) minutes after that data was fetched\./,
  );
  assert.ok(entry && result, path + " states the single-entry and combined search cache reuse times");
  return { entry: Number(entry[1]), result: Number(result[1]) };
}

test("llms.txt and privacy state the maximum search cache reuse time", async () => {
  for (const ttl of [DEFAULT_MEMORY_TTL_SECONDS, DEFAULT_EDGE_TTL_SECONDS]) {
    assert.ok(Number.isFinite(ttl) && ttl > 0);
  }
  for (const path of ["/llms.txt", "/privacy"]) {
    const body = await page(path);
    assert.deepEqual(publishedMinutes(body, path), { entry: ENTRY_MINUTES, result: MAX_MINUTES }, path);
    const expected =
      `Each search cache entry can be reused for up to about ${ENTRY_MINUTES} minutes. ` +
      `Results built from cached registry data can be reused for up to about ${MAX_MINUTES} minutes after that data was fetched. ` +
      "The cache is kept in memory and in Cloudflare's edge cache. The cache keys include search query text.";
    assert.ok(body.includes(expected), path);
    assert.doesNotMatch(body, /can be reused from cache for up to about \d+ minutes/);
    assert.doesNotMatch(body, /5-minute search-results cache/);
    assert.doesNotMatch(body, /Search queries and their results are kept in a cache for 5 minutes/);
  }
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes("The cache is kept in memory and in Cloudflare's edge cache. The cache keys include search query text."));
  assert.ok(readme.includes(`Each search cache entry can be reused for up to about ${ENTRY_MINUTES} minutes.`));
  assert.ok(
    readme.includes(
      `Results built from cached registry data can be reused for up to about ${MAX_MINUTES} minutes after that data was fetched.`,
    ),
  );
});

test("search data is never reused beyond the published cache limit", async () => {
  const limits = [];
  for (const path of ["/llms.txt", "/privacy"]) {
    limits.push(publishedMinutes(await page(path), path).result);
  }
  const publishedBoundMs = Math.min(...limits) * 60 * 1000;

  let time = 0;
  let upstreamCalls = 0;
  let fresh = false;
  const entries = new Map();
  const edge = {
    async match(request) {
      const entry = entries.get(request.url);
      if (!entry || time >= entry.expires) return undefined;
      return entry.response.clone();
    },
    async put(request, response) {
      const ttl = Number(response.headers.get("cache-control").match(/max-age=(\d+)/)[1]);
      entries.set(request.url, { response: response.clone(), expires: time + ttl * 1000 });
    },
  };

  const originalFetch = globalThis.fetch;
  after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url) => {
    assert.ok(String(url).startsWith("https://registry.modelcontextprotocol.io/"), String(url));
    upstreamCalls++;
    return new Response(
      JSON.stringify({
        servers: [
          {
            server: {
              name: "io.github.example/" + (fresh ? "example-new" : "example-old"),
              version: "1.0.0",
            },
            _meta: {},
          },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };

  function isolate() {
    const results = createSearchResultCache({ edgeCache: edge, now: () => time });
    const registry = createRegistryCache({ edgeCache: edge, now: () => time });
    return () => ({ resultCache: results.forRequest(), cache: registry.forRequest() });
  }

  async function search(isolateOptions, atMs, limit) {
    time = atMs;
    const outcome = await executeToolCall("search_servers", { query: "example", limit }, isolateOptions());
    await Promise.resolve();
    assert.equal(Boolean(outcome.result.isError), false);
    const text = outcome.result.content[0].text;
    const old = text.includes("example-old");
    if (old) {
      assert.ok(atMs < MAX_MINUTES * 60 * 1000, "cached search data reused beyond the derived limit");
      assert.ok(
        atMs < publishedBoundMs,
        "cached search data reused at " + atMs / 1000 + "s, beyond published limit of " + publishedBoundMs / 1000 + "s",
      );
    } else {
      assert.ok(text.includes("example-new"));
    }
    return old;
  }

  const edgeMs = DEFAULT_EDGE_TTL_SECONDS * 1000;
  const memoryMs = DEFAULT_MEMORY_TTL_SECONDS * 1000;

  await search(isolate(), 0, 10);
  assert.equal(upstreamCalls, 1);
  fresh = true;

  // A second isolate reads the registry response from the edge cache just
  // before it expires, starting a new memory lifetime.
  const second = isolate();
  assert.equal(await search(second, edgeMs - 1, 11), true);

  // Just before that memory entry expires, another limit builds a new
  // finished result from the same registry response.
  const resultCreated = edgeMs + memoryMs - 2;
  assert.equal(await search(second, resultCreated, 12), true);

  // A third isolate copies that finished result into its own memory just
  // before the result expires at the edge.
  const third = isolate();
  assert.equal(await search(third, resultCreated + edgeMs - 1, 12), true);
  const lastReuse = resultCreated + edgeMs + memoryMs - 2;
  assert.equal(await search(third, lastReuse, 12), true);
  assert.equal(upstreamCalls, 1);
  // The observed worst case must match the derived bound, rounded up.
  assert.equal(Math.ceil((lastReuse + 1) / 60000), MAX_MINUTES);

  // Once the bound is reached, the next searches must return fresh data.
  assert.equal(await search(third, MAX_MINUTES * 60 * 1000, 12), false);
  for (const limit of [10, 11, 12]) {
    await search(second, MAX_MINUTES * 60 * 1000, limit);
  }
});
