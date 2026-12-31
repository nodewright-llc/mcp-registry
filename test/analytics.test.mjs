// Hosted-only query analytics (remote/analytics.mjs) written to a Workers
// Analytics Engine binding. No network: the registry is mocked and the binding
// is a stand-in that records writeDataPoint calls.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { executeToolCall } from "../server.mjs";
import { handleMcpHttp } from "../remote/http.mjs";
import {
  ANALYTICS_SCHEMA,
  MATCH_EXACT,
  MATCH_NO_RESULTS,
  MATCH_NONE_RECORDED,
  MATCH_SUBSTRING,
  MATCH_WORDS,
  createAnalytics,
  matchTierOf,
  toolEvent,
} from "../remote/analytics.mjs";

const OFFICIAL_META = "io.modelcontextprotocol.registry/official";
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const CLIENT_IP = "203.0.113.77";
const SECRET_TOKEN = "sk-live-SECRET-0123456789abcdef";
const SESSION_ID = "session-7f3e9a1c";
const USER_AGENT = "SecretClient/9.9 (hostname=alice-laptop)";
const COOKIE = "sid=cookie-value-42";

function named(name) {
  return {
    server: { name, version: "1.0.0", title: name, description: `${name} server`, packages: [], remotes: [] },
    _meta: { [OFFICIAL_META]: { status: "active", isLatest: true, publishedAt: "2026-01-01T00:00:00Z" } },
  };
}

let fetchQueue = Promise.resolve();
function withMockFetch(mock, fn) {
  const run = fetchQueue.then(async () => {
    const original = globalThis.fetch;
    globalThis.fetch = mock;
    try {
      await fn();
    } finally {
      globalThis.fetch = original;
    }
  });
  fetchQueue = run.then(() => {}, () => {});
  return run;
}

function registryOf(names) {
  return async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.includes("/versions/")) {
      return new Response(JSON.stringify({ detail: "Server not found" }), { status: 404 });
    }
    const search = (parsed.searchParams.get("search") ?? "").toLowerCase();
    const hits = names.filter((name) => name.toLowerCase().includes(search));
    return new Response(JSON.stringify({ servers: hits.map(named), metadata: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function fakeDataset() {
  const points = [];
  return { points, writeDataPoint: (point) => points.push(point) };
}

// A Worker-like ctx.waitUntil that the test can drain.
function fakeWaitUntil() {
  const pending = [];
  const fn = (promise) => pending.push(promise);
  fn.drain = () => Promise.all(pending);
  fn.count = () => pending.length;
  return fn;
}

function call(name, args, id = 1) {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": CLIENT_IP,
      "x-forwarded-for": CLIENT_IP,
      authorization: `Bearer ${SECRET_TOKEN}`,
      "mcp-session-id": SESSION_ID,
      "user-agent": USER_AGENT,
      cookie: COOKIE,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
}

const NAMES = ["com.newrelic/mcp-server", "io.github.someone/new-relic-tools"];

test("a tools/call records tool, normalized query, result count, zero flag, latency and status", async () => {
  const dataset = fakeDataset();
  const waitUntil = fakeWaitUntil();
  const analytics = createAnalytics(dataset, { waitUntil, version: pkg.version });
  await withMockFetch(registryOf(NAMES), async () => {
    const res = await handleMcpHttp(call("search_servers", { query: "  New \t Relic  " }), { analytics });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result.isError, false);
  });
  assert.equal(waitUntil.count(), 1, "the write is handed to ctx.waitUntil");
  await waitUntil.drain();
  assert.equal(dataset.points.length, 1);
  const [point] = dataset.points;
  assert.deepEqual(Object.keys(point).sort(), ["blobs", "doubles", "indexes"]);
  assert.deepEqual(point.indexes, ["search_servers"]);
  assert.deepEqual(point.blobs, ["search_servers", "", "ok", pkg.version, "ok"]);
  assert.equal(JSON.stringify(point).toLowerCase().includes("new relic"), false);
  assert.equal(point.doubles.length, 5);
  assert.equal(point.doubles[0], 2, "result count");
  assert.ok(point.doubles[1] >= 0, "latency_ms");
  assert.equal(point.doubles[2], 0, "zero_result");
  assert.equal(point.doubles[3], 0, "is_error");
  assert.equal(point.doubles[4], MATCH_EXACT, "match_tier: the official New Relic server is in the top 3");
  assert.deepEqual(Object.keys(ANALYTICS_SCHEMA), [
    "index1", "blob1", "blob2", "blob3", "blob4", "blob5", "double1", "double2", "double3", "double4", "double5",
  ]);
});

test("recorded data never contains the IP, headers, user agent, auth token, cookie or session id", async () => {
  const dataset = fakeDataset();
  const waitUntil = fakeWaitUntil();
  const analytics = createAnalytics(dataset, { waitUntil, version: pkg.version });
  await withMockFetch(registryOf(NAMES), async () => {
    for (const [tool, args] of [
      ["search_servers", { query: "newrelic" }],
      ["list_servers", { namespace: "com.newrelic" }],
      ["get_server", { name: "com.newrelic/mcp-server" }],
      ["search_servers", { query: "ab" }],
    ]) {
      await handleMcpHttp(call(tool, args), { analytics });
    }
  });
  await waitUntil.drain();
  assert.equal(dataset.points.length, 4);
  const dump = JSON.stringify(dataset.points).toLowerCase();
  for (const secret of [
    CLIENT_IP,
    SECRET_TOKEN,
    SESSION_ID,
    USER_AGENT,
    COOKIE,
    "alice",
    "bearer",
    "mcp.example",
    "newrelic",
    "com.newrelic",
  ]) {
    assert.equal(dump.includes(secret.toLowerCase()), false, `leaked ${secret}`);
  }
  for (const point of dataset.points) {
    assert.equal(point.blobs.length, 5);
    assert.equal(point.blobs[1], "", "query text is not stored");
    assert.equal(point.doubles.length, 5);
  }
  // The analytics module never touches a Request or its headers.
  const source = readFileSync(new URL("../remote/analytics.mjs", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /headers|cf-connecting-ip|user-agent|authorization|cookie|session/i);
});

test("zero results, input errors, and not-found lookups get their own flags and status", async () => {
  const dataset = fakeDataset();
  const analytics = createAnalytics(dataset, { version: pkg.version });
  await withMockFetch(registryOf(NAMES), async () => {
    await handleMcpHttp(call("search_servers", { query: "nothing-matches" }), { analytics });
    await handleMcpHttp(call("search_servers", { query: "ab" }), { analytics });
    await handleMcpHttp(call("get_server", { name: "io.github.someone/missing" }), { analytics });
  });
  const [zero, input, missing] = dataset.points;
  assert.deepEqual(zero.blobs.slice(0, 3), ["search_servers", "", "ok"]);
  assert.equal(JSON.stringify(zero).includes("nothing-matches"), false);
  assert.deepEqual(zero.doubles.filter((_, i) => i !== 1), [0, 1, 0, MATCH_NO_RESULTS]);
  assert.deepEqual(input.blobs.slice(0, 3), ["search_servers", "", "input_error"]);
  assert.deepEqual(input.doubles.filter((_, i) => i !== 1), [0, 0, 1, MATCH_NONE_RECORDED]);
  assert.deepEqual(missing.blobs.slice(0, 3), ["get_server", "", "not_found"]);
  assert.equal(JSON.stringify(missing).includes("missing"), false);
  assert.equal(missing.doubles[3], 1);
  assert.equal(missing.doubles[4], MATCH_NONE_RECORDED, "only search_servers gets a match tier");
});

test("match_tier: best of the top 3 results, from names and official flags only", () => {
  const search = (query, servers, officialFor) =>
    matchTierOf("search_servers", { servers, count: servers.length, officialFor }, true);
  const s = (name, official = false) => ({ name, official });
  // Official server, or a name that is the query: found.
  assert.equal(search("payfast", [s("ai.other/payments"), s("com.payfast/mcp", true)], "payfast"), MATCH_EXACT);
  assert.equal(search("ledger", [s("ai.beledgerlent/ledgerlent"), s("com.myclawn/ledger")], "ledger"), MATCH_EXACT);
  // Whole words in the name after the slash: found.
  assert.equal(search("ledger", [s("ai.beledgerlent/ledgerlent"), s("com.x/pdf-to-ledger")], "ledger"), MATCH_WORDS);
  // Only substring hits (or a hit only in the namespace): results, but not found.
  assert.equal(search("ledger", [s("ai.beledgerlent/ledgerlent"), s("so.ledgerlent/scan")], "ledger"), MATCH_SUBSTRING);
  assert.equal(search("pdf", [s("chat.pdf/mcp")], "pdf"), MATCH_SUBSTRING);
  // Only the top 3 count.
  const late = [s("a.x/ledgerlent"), s("b.x/ledgerlent"), s("c.x/ledgerlent"), s("d.x/ledger")];
  assert.equal(search("ledger", late, "ledger"), MATCH_SUBSTRING);
  // No results, no key, failed calls and other tools.
  assert.equal(search("nothing", [], "nothing"), MATCH_NO_RESULTS);
  assert.equal(search("ab", [s("a.x/ab")], null), MATCH_SUBSTRING);
  assert.equal(matchTierOf("search_servers", { servers: [s("com.x/ledger")], officialFor: "ledger" }, false), MATCH_NONE_RECORDED);
  assert.equal(matchTierOf("list_servers", { servers: [s("com.x/ledger")], officialFor: "ledger" }, true), MATCH_NONE_RECORDED);
  assert.equal(matchTierOf("search_servers", null, true), MATCH_NO_RESULTS);
});

test("without the binding analytics is a no-op and responses are unchanged", async () => {
  assert.equal(createAnalytics(undefined), null);
  assert.equal(createAnalytics(null), null);
  assert.equal(createAnalytics({}), null);
  await withMockFetch(registryOf(NAMES), async () => {
    const withNull = await handleMcpHttp(call("search_servers", { query: "newrelic" }), { analytics: null });
    const without = await handleMcpHttp(call("search_servers", { query: "newrelic" }));
    assert.deepEqual(await withNull.json(), await without.json());
  });
});

test("a throwing binding, waitUntil, or recorder never breaks or changes a response", async () => {
  const errors = [];
  const throwing = { writeDataPoint() { throw new Error("analytics engine down"); } };
  const recorders = [
    createAnalytics(throwing, { onError: (err) => errors.push(err.message) }),
    createAnalytics(throwing, { waitUntil: () => { throw new Error("no ctx"); } }),
    { record() { throw new Error("broken recorder"); } },
  ];
  await withMockFetch(registryOf(NAMES), async () => {
    const expected = await (await handleMcpHttp(call("search_servers", { query: "newrelic" }))).json();
    for (const analytics of recorders) {
      const res = await handleMcpHttp(call("search_servers", { query: "newrelic" }), { analytics });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), expected);
    }
  });
  assert.deepEqual(errors, ["analytics engine down"]);
});

test("a request past the deadline is recorded once with status deadline", async () => {
  const dataset = fakeDataset();
  const analytics = createAnalytics(dataset, {});
  await withMockFetch(
    (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    async () => {
      const res = await handleMcpHttp(call("search_servers", { query: "slowquery" }), { analytics, deadlineMs: 20 });
      assert.equal(res.status, 504);
      await new Promise((resolve) => setTimeout(resolve, 30));
    },
  );
  assert.equal(dataset.points.length, 1);
  assert.deepEqual(dataset.points[0].blobs.slice(0, 3), ["search_servers", "", "deadline"]);
  assert.equal(JSON.stringify(dataset.points[0]).includes("slowquery"), false);
  assert.equal(dataset.points[0].doubles[3], 1);
});

test("non-tool requests are not recorded", async () => {
  const dataset = fakeDataset();
  const analytics = createAnalytics(dataset, {});
  const init = new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal((await handleMcpHttp(init, { analytics })).status, 200);
  assert.equal((await handleMcpHttp(new Request("https://mcp.example/"), { analytics })).status, 200);
  assert.equal(dataset.points.length, 0);
});

test("tool events keep counts and match tier and store no query text", () => {
  const searchEvent = toolEvent({
    tool: "search_servers",
    args: { query: "  New \t Relic  " },
    payload: {
      servers: [{ name: "com.newrelic/mcp-server", official: true }],
      count: 1,
      officialFor: "newrelic",
    },
    status: "ok",
    latencyMs: 12.6,
  });
  assert.equal(searchEvent.query, "");
  assert.equal(searchEvent.matchTier, MATCH_EXACT);
  assert.equal(JSON.stringify(searchEvent).toLowerCase().includes("new relic"), false);
  const listEvent = toolEvent({
    tool: "list_servers",
    args: { namespace: "COM.Stripe", updated_since: "2026-12-01T00:00:00Z" },
    payload: { count: 3 },
    status: "ok",
    latencyMs: 12.6,
  });
  assert.deepEqual(listEvent, {
    tool: "list_servers",
    query: "",
    status: "ok",
    resultCount: 3,
    zeroResult: false,
    isError: false,
    latencyMs: 13,
    matchTier: MATCH_NONE_RECORDED,
    reasonCode: "ok",
  });
  assert.equal(JSON.stringify(listEvent).toLowerCase().includes("stripe"), false);
  const weird = toolEvent({ tool: "Weird Tool <script>", args: { query: "secret-word" }, status: "deadline" });
  assert.equal(weird.tool, "unknown");
  assert.equal(weird.query, "");
});

test("stdio and the npm package collect nothing; only the Worker wires the optional binding", () => {
  const server = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  const core = readFileSync(new URL("../lib/core.mjs", import.meta.url), "utf8");
  const node = readFileSync(new URL("../remote/node.mjs", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../remote/worker.mjs", import.meta.url), "utf8");
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  for (const source of [server, core, node]) {
    assert.doesNotMatch(source, /analytics\.mjs|createAnalytics|writeDataPoint|MCP_ANALYTICS/);
  }
  assert.match(worker, /createAnalytics\(env\?\.MCP_ANALYTICS/);
  assert.match(toml, /^\[\[analytics_engine_datasets\]\]$/m);
  assert.match(toml, /^binding = "MCP_ANALYTICS"$/m);
  assert.match(toml, /^dataset = "[a-z0-9_]+"$/m);
  // executeToolCall without options (the stdio path) works and reports nowhere.
  return withMockFetch(registryOf(NAMES), async () => {
    const outcome = await executeToolCall("search_servers", { query: "newrelic" });
    assert.equal(outcome.result.isError, false);
  });
});

test("a query for a vendor that is not listed still reports its match tier", () => {
  const item = { server: { name: "com.example/ledger", version: "1.0.0" } };
  return withMockFetch(async () => Response.json({ servers: [item], metadata: {} }), async () => {
    let info;
    const { result } = await executeToolCall("search_servers", { query: "ledger" }, { onToolResult: (value) => { info = value; } });
    assert.equal(result.structuredContent.officialFor, null);
    assert.equal(matchTierOf("search_servers", info.payload, true), MATCH_EXACT);
  });
});
