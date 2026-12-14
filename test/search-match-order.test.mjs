// Within the same official flag, search_servers puts servers whose name after
// the slash is the query first, then names that hold the query as whole words,
// then the rest, each group by name. Registry search matches any substring, so
// before this "excel" listed ai.beexcellent/excellent (a restaurant tool) first.
// The names below are real registry names from the "excel", "pdf", "shopify"
// and "amazon" searches seen on the hosted server on Dec 12, 2026.
// Hand-run endpoint checks (lib/endpoint-checks.mjs) come before the name
// match. The name-match tests run at a time when every check has expired, so
// only the name decides; the endpoint tests set the time inside the window.

import assert from "node:assert/strict";
import test from "node:test";

import { UNTRUSTED_THIRD_PARTY_LABEL, executeToolCall } from "../server.mjs";
import { CHECK_MAX_AGE_DAYS, ENDPOINT_CHECKS, UNCHECKED_RANK, endpointRank } from "../lib/endpoint-checks.mjs";

// Long after every check in ENDPOINT_CHECKS has expired.
const CHECKS_EXPIRED = Date.parse("2100-01-01");
// The day after the Dec 14, 2026 checks.
const CHECKS_FRESH = Date.parse("2026-12-15T12:00:00Z");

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

async function searchNames(names, query, now = CHECKS_EXPIRED) {
  let found;
  await withMockFetch(registryOf(names), async () => {
    const outcome = await executeToolCall("search_servers", { query }, { now });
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

test("endpoint checks: dead servers drop below unchecked ones, sign-in below no sign-in", async () => {
  // Real "pdf" names: docwand did not answer; brewmypdf and faceabot did.
  const pdfNames = ["app.docwand/pdf", "com.brewmypdf/pdf", "com.faceabot/pdf", "com.ifillpdf/pdf", "ai.cybernative/pdf-check"];
  const pdf = await searchNames(pdfNames, "pdf", CHECKS_FRESH);
  assert.deepEqual(pdf.servers.map((server) => server.name), [
    "com.brewmypdf/pdf",
    "com.faceabot/pdf",
    "com.ifillpdf/pdf",
    "ai.cybernative/pdf-check",
    "app.docwand/pdf",
  ]);
  // Real "shopify" names: universalmcp asks for a sign-in, so it ranks after
  // the two that answered without one, but before unchecked servers.
  const shopifyNames = ["ai.sprites/shopify", "app.universalmcp/shopify", "com.hasdata/shopify", "com.insightfulpipe/shopify"];
  const shopify = await searchNames(shopifyNames, "shopify", CHECKS_FRESH);
  assert.deepEqual(shopify.servers.map((server) => server.name), [
    "ai.sprites/shopify",
    "com.hasdata/shopify",
    "app.universalmcp/shopify",
    "com.insightfulpipe/shopify",
  ]);
  // A checked package-only server counts as working without a sign-in.
  const excelNames = ["app.universalmcp/microsoft-excel", "com.myclawn/excel", "io.github.sezzlee/excel", "io.github.a/excel"];
  const excel = await searchNames(excelNames, "excel", CHECKS_FRESH);
  assert.deepEqual(excel.servers.map((server) => server.name), [
    "com.myclawn/excel",
    "io.github.sezzlee/excel",
    "app.universalmcp/microsoft-excel",
    "io.github.a/excel",
  ]);
});

test("endpoint checks expire, and never outrank an official server", async () => {
  const pdfNames = ["app.docwand/pdf", "com.brewmypdf/pdf", "com.faceabot/pdf"];
  const old = await searchNames(pdfNames, "pdf", CHECKS_FRESH + (CHECK_MAX_AGE_DAYS + 1) * 24 * 60 * 60 * 1000);
  assert.deepEqual(old.servers.map((server) => server.name), ["app.docwand/pdf", "com.brewmypdf/pdf", "com.faceabot/pdf"]);

  // "microsoft" is an allowlisted vendor (com.microsoft). The sign-in-checked
  // app.universalmcp/microsoft-excel never passes Microsoft's own server.
  const microsoft = await searchNames(["app.universalmcp/microsoft-excel", "com.microsoft/workiq-wordserver"], "microsoft", CHECKS_FRESH);
  assert.deepEqual(microsoft.servers.map((server) => [server.name, server.official]), [
    ["com.microsoft/workiq-wordserver", true],
    ["app.universalmcp/microsoft-excel", false],
  ]);
});

test("endpointRank: states, unknown names, bad dates and checks from the future", () => {
  const checks = new Map([
    ["a/open", { state: "open", checkedAt: "2026-12-14" }],
    ["a/pkg", { state: "package", checkedAt: "2026-12-14" }],
    ["a/signin", { state: "signin", checkedAt: "2026-12-14" }],
    ["a/dead", { state: "dead", checkedAt: "2026-12-14" }],
    ["a/odd", { state: "maybe", checkedAt: "2026-12-14" }],
    ["a/nodate", { state: "dead", checkedAt: "soon" }],
    ["a/later", { state: "dead", checkedAt: "2027-06-01" }],
  ]);
  const rank = (name) => endpointRank(name, CHECKS_FRESH, checks);
  assert.deepEqual(
    ["a/open", "a/pkg", "a/signin", "a/dead", "a/odd", "a/nodate", "a/later", "a/none", null].map(rank),
    [0, 0, 1, 3, UNCHECKED_RANK, UNCHECKED_RANK, UNCHECKED_RANK, UNCHECKED_RANK, UNCHECKED_RANK],
  );
  // Every shipped entry has a known state and a valid date.
  for (const [name, check] of ENDPOINT_CHECKS) {
    assert.ok(["open", "package", "signin", "dead"].includes(check.state), name);
    assert.ok(Number.isFinite(Date.parse(check.checkedAt)), name);
    assert.match(name, /^[^/]+\/[^/]+$/, name);
  }
});
