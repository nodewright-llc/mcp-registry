// Within the same official flag, search_servers puts servers whose name after
// the slash is the query first, then names that hold the query as whole words,
// then the rest, each group by name. Registry search matches any substring, so
// before this "excel" listed ai.beexcellent/excellent (a restaurant tool) first.
// The names below are real registry names from the "excel", "pdf", "shopify"
// and "amazon" searches seen on the hosted server on Dec 12, 2026.

import assert from "node:assert/strict";
import test from "node:test";

import { UNTRUSTED_THIRD_PARTY_LABEL, executeToolCall } from "../server.mjs";

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";

function record(name) {
  return {
    server: { name, version: "1.0.0", description: `about ${name}` },
    _meta: { [OFFICIAL_META]: { status: "active", isLatest: true, publishedAt: "2026-01-01T00:00:00Z" } },
  };
}

// Answers like the registry: a case-insensitive substring match on the whole
// name, sorted by name, one page.
function registryOf(names) {
  return async (url) => {
    const search = (new URL(String(url)).searchParams.get("search") ?? "").toLowerCase();
    const hits = names.filter((name) => name.toLowerCase().includes(search)).sort();
    return new Response(JSON.stringify({ servers: hits.map(record), metadata: { count: hits.length } }), { status: 200 });
  };
}

let fetchQueue = Promise.resolve();
function withMockFetch(mock, fn) {
  const run = fetchQueue.then(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock;
    try {
      await fn();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  fetchQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function searchNames(names, query, extra = {}) {
  let found;
  await withMockFetch(registryOf(names), async () => {
    const outcome = await executeToolCall("search_servers", { query, ...extra });
    const text = outcome.result.content[0].text;
    assert.equal(outcome.result.isError, false, text);
    found = JSON.parse(text.slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
  });
  return found;
}

test("excel: Excel servers come before names that only contain the letters", async () => {
  const names = [
    "ai.beexcellent/excellent",
    "ai.beexcellent/reference",
    "app.universalmcp/microsoft-excel",
    "cn.com.grapecity/gcexcel",
    "com.betteranalyst/pdf-to-excel",
    "com.myclawn/excel",
    "io.github.sezzlee/excel",
    "so.excellent/scan",
  ];
  const body = await searchNames(names, "excel");
  assert.deepEqual(body.servers.map((server) => server.name), [
    "com.myclawn/excel",
    "io.github.sezzlee/excel",
    "app.universalmcp/microsoft-excel",
    "com.betteranalyst/pdf-to-excel",
    "ai.beexcellent/excellent",
    "ai.beexcellent/reference",
    "cn.com.grapecity/gcexcel",
    "so.excellent/scan",
  ]);
  for (const server of body.servers) assert.equal(server.official, false, server.name);
});

test("pdf: a match only in the namespace ranks after PDF servers", async () => {
  const names = [
    "ai.cybernative/pdf-check",
    "app.docwand/pdf",
    "app.replit.austere-unsteady-pdf/free-agent-economy-lab",
    "chat.pdf/mcp",
    "co.byondr/pdf-tools",
  ];
  const body = await searchNames(names, "pdf");
  assert.deepEqual(body.servers.map((server) => server.name), [
    "app.docwand/pdf",
    "ai.cybernative/pdf-check",
    "co.byondr/pdf-tools",
    "app.replit.austere-unsteady-pdf/free-agent-economy-lab",
    "chat.pdf/mcp",
  ]);
});

test("shopify and amazon: servers named for the store come first", async () => {
  const names = [
    "ai.agentapigate/amazon-product-walmart-shopify-ecommerce-mcp",
    "ai.agentxray/amazon-seller-mcp",
    "ai.gossiper/shopify-admin-mcp",
    "ai.sprites/shopify",
    "ai.trendsapi/amazon",
    "app.universalmcp/shopify",
    "com.mambabuilt/mcp-shopify-app-store-chrome-web-store-listings",
    "io.github.x/myshopifytool",
  ];
  const shopify = await searchNames(names, "shopify");
  assert.deepEqual(shopify.servers.map((server) => server.name), [
    "ai.sprites/shopify",
    "app.universalmcp/shopify",
    "ai.agentapigate/amazon-product-walmart-shopify-ecommerce-mcp",
    "ai.gossiper/shopify-admin-mcp",
    "com.mambabuilt/mcp-shopify-app-store-chrome-web-store-listings",
    "io.github.x/myshopifytool",
  ]);
  const amazon = await searchNames(names, "amazon");
  assert.deepEqual(amazon.servers.map((server) => server.name), [
    "ai.trendsapi/amazon",
    "ai.agentapigate/amazon-product-walmart-shopify-ecommerce-mcp",
    "ai.agentxray/amazon-seller-mcp",
  ]);
});

test("several words and camel case", async () => {
  const names = ["io.github.a/newrelic-tools", "io.github.b/new-relic", "io.github.c/NewRelicMcp", "io.github.d/brandnewrelicx"];
  // "new relic" searches newrelic, new-relic and new_relic.
  const body = await searchNames(names, "new relic");
  assert.deepEqual(body.servers.map((server) => server.name), [
    "io.github.b/new-relic",
    "io.github.a/newrelic-tools",
    "io.github.c/NewRelicMcp",
    "io.github.d/brandnewrelicx",
  ]);
});

test("a query with no word to match keeps the order by name", async () => {
  const names = ["io.github.b/mcp", "io.github.a/my-mcp-thing", "io.github.c/mcpx"];
  const body = await searchNames(names, "mcp");
  assert.deepEqual(body.servers.map((server) => server.name), [
    "io.github.a/my-mcp-thing",
    "io.github.b/mcp",
    "io.github.c/mcpx",
  ]);
});
