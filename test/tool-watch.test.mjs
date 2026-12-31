// Tool-list hashing, change detection, and the 2026-07-28 / 2025-06-18 fallback.
// No D1 and no network: fetch is mocked.

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED_METHODS,
  MAX_BODY_BYTES,
  MAX_TOOLS,
  SPEC_2025_06_18,
  SPEC_2026_07_28,
  assertAllowedMethod,
  buildRpc,
  diffToolLists,
  hashTool,
  hashToolList,
  planToolWrite,
  watchRemotes,
} from "../status/src/tool-watch.mjs";

const URL = "https://mcp.example.com/mcp";

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function withFetch(handler, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const call = { url: String(url), method: init.method, body, headers: new Headers(init.headers), redirect: init.redirect };
    calls.push(call);
    return handler(call);
  };
  try {
    return { ...(await fn()), calls };
  } finally {
    globalThis.fetch = original;
  }
}

const alpha = {
  name: "alpha",
  title: "Alpha",
  description: "do not store this sentence",
  inputSchema: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } } },
  outputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
};

test("a tool hash ignores object key order and changes when the description changes", () => {
  const a = hashTool(alpha);
  const reordered = hashTool({
    ...alpha,
    inputSchema: { properties: { a: { type: "number" }, b: { type: "string" } }, type: "object" },
  });
  assert.equal(a.hash, reordered.hash);
  assert.equal(a.name, "alpha");
  assert.equal("description" in a, false);
  const changed = hashTool({ ...alpha, description: "different" });
  assert.notEqual(changed.hash, a.hash);
  assert.notEqual(changed.fields.description, a.fields.description);
  assert.equal(changed.fields.name, a.fields.name);
  assert.equal(changed.fields.inputSchema, a.fields.inputSchema);
  assert.equal(changed.fields.annotations, a.fields.annotations);
  const notes = hashTool({ ...alpha, annotations: { readOnlyHint: false } });
  assert.notEqual(notes.fields.annotations, a.fields.annotations);
  assert.equal(notes.fields.description, a.fields.description);
  const schemaChanged = hashTool({ ...alpha, inputSchema: { type: "object" } });
  assert.notEqual(schemaChanged.fields.inputSchema, a.fields.inputSchema);
  assert.doesNotMatch(JSON.stringify(a.fields), /do not store/);
  const outputOnly = hashTool({ ...alpha, outputSchema: { type: "object", properties: { ok: { type: "boolean" } } } });
  assert.notEqual(outputOnly.fields.outputSchema, a.fields.outputSchema);
  assert.equal(outputOnly.fields.name, a.fields.name);
  assert.equal(outputOnly.fields.description, a.fields.description);
  assert.equal(outputOnly.fields.inputSchema, a.fields.inputSchema);
  assert.equal(outputOnly.fields.annotations, a.fields.annotations);
  const [event] = diffToolLists([a], [outputOnly]);
  assert.equal(event.changeType, "changed");
  assert.deepEqual(event.fields, ["outputSchema"]);
  assert.equal(event.fieldHashes.outputSchema.hash, outputOnly.fields.outputSchema);
  assert.equal(event.fieldHashes.outputSchema.previous, a.fields.outputSchema);
  assert.doesNotMatch(JSON.stringify(event), /boolean/);
});

test("the list hash covers order, and diff reports added, removed and changed", () => {
  const first = hashToolList([alpha, { name: "beta", description: "b", inputSchema: { type: "object" } }]);
  const same = hashToolList([
    { name: "beta", description: "b", inputSchema: { type: "object" } },
    alpha,
  ]);
  assert.notEqual(first.listHash, same.listHash, "order is part of the list hash");
  assert.deepEqual(
    diffToolLists(first.tools, same.tools).map((e) => e.changeType),
    [],
    "order alone is not an added, removed or changed tool",
  );
  const next = hashToolList([
    { ...alpha, description: "edited" },
    { name: "gamma", description: "g", inputSchema: {} },
  ]);
  const events = diffToolLists(first.tools, next.tools);
  assert.deepEqual(
    events.map((e) => e.changeType).sort(),
    ["added", "changed", "removed"],
  );
  assert.equal(events.find((e) => e.changeType === "added").toolName, "gamma");
  assert.equal(events.find((e) => e.changeType === "removed").toolName, "beta");
  const edited = events.find((e) => e.changeType === "changed");
  assert.equal(edited.toolName, "alpha");
  assert.deepEqual(edited.fields, ["description"]);
  assert.equal(typeof edited.fieldHashes.description.hash, "string");
  assert.doesNotMatch(JSON.stringify(edited.fieldHashes), /edited/);
  assert.equal(diffToolLists(null, next.tools).length, 0, "a missing baseline emits nothing");
});

test("the first stored list is a baseline and a later list records changes without descriptions", () => {
  const first = hashToolList([alpha]);
  const remote = { id: 7, server_name: "com.example/mcp", list_hash: null, tools_json: null };
  const baseline = planToolWrite(remote, { specVersion: SPEC_2026_07_28, ...first }, "2026-12-17T00:00:00.000Z");
  assert.equal(baseline.changes.length, 0);
  assert.equal(baseline.snapshot.list_hash, first.listHash);
  assert.doesNotMatch(baseline.snapshot.tools_json, /do not store/);
  const second = hashToolList([{ ...alpha, inputSchema: { type: "string" } }]);
  const follow = planToolWrite(
    { ...remote, list_hash: first.listHash, tools_json: baseline.state.tools_json },
    { specVersion: SPEC_2026_07_28, ...second },
    "2026-12-17T01:00:00.000Z",
  );
  assert.equal(follow.changes.length, 1);
  assert.equal(follow.changes[0].change_type, "changed");
  assert.equal(follow.changes[0].tool_name, "alpha");
  assert.doesNotMatch(JSON.stringify(follow.changes), /do not store/);
  const same = planToolWrite(
    { ...remote, list_hash: second.listHash, tools_json: follow.state.tools_json },
    { specVersion: SPEC_2026_07_28, ...second },
    "2026-12-17T02:00:00.000Z",
  );
  assert.equal(same, null, "an unchanged hash is not rewritten");
  const skipped = planToolWrite(
    {
      ...remote,
      list_hash: first.listHash,
      tools_json: JSON.stringify({ skipped: true, listHash: first.listHash }),
    },
    { specVersion: SPEC_2026_07_28, ...second },
    "2026-12-17T03:00:00.000Z",
  );
  assert.equal(skipped.changes.length, 1);
  assert.equal(skipped.changes[0].change_type, "changed");
  assert.equal(skipped.changes[0].fields_json, "{}");
});

test("buildRpc refuses tools/call and the allowlist is the four read methods", () => {
  assert.deepEqual(ALLOWED_METHODS, ["server/discover", "tools/list", "initialize", "notifications/initialized"]);
  assert.throws(() => buildRpc("tools/call"), /refusing/);
  assert.throws(() => assertAllowedMethod("tools/call"), /refusing/);
  const discover = buildRpc("server/discover", { id: "discover-1", protocolVersion: SPEC_2026_07_28 });
  assert.equal(discover.params._meta["io.modelcontextprotocol/protocolVersion"], SPEC_2026_07_28);
  assert.deepEqual(discover.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
  const init = buildRpc("initialize", { legacy: true });
  assert.equal(init.params.protocolVersion, SPEC_2025_06_18);
  assert.equal(init.params._meta, undefined);
});

test("a 2026-07-28 server is discovered and listed, with no initialize and no tools/call", async () => {
  const { calls, results } = await withFetch(
    (call) => {
      assert.equal(call.redirect, "manual");
      assert.equal(call.headers.get("authorization"), null);
      if (call.body.method === "server/discover") {
        assert.equal(call.headers.get("mcp-protocol-version"), SPEC_2026_07_28);
        assert.equal(call.headers.get("mcp-method"), "server/discover");
        return json({
          jsonrpc: "2.0",
          id: call.body.id,
          result: { resultType: "complete", supportedVersions: [SPEC_2026_07_28], capabilities: { tools: {} } },
        });
      }
      assert.equal(call.body.method, "tools/list");
      assert.equal(call.headers.get("mcp-method"), "tools/list");
      return json({
        jsonrpc: "2.0",
        id: call.body.id,
        result: { resultType: "complete", tools: [alpha], ttlMs: 1000, cacheScope: "public" },
      });
    },
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { userAgent: "NodeWright-test", timeoutMs: 1000 }),
  );
  assert.deepEqual(
    calls.map((c) => c.body.method),
    ["server/discover", "tools/list"],
  );
  const [remote] = results;
  assert.equal(remote.authHint, "open");
  assert.equal(remote.httpStatus, 200);
  assert.equal(remote.specVersion, SPEC_2026_07_28);
  assert.equal(remote.toolSnapshot.toolCount, 1);
  assert.equal(remote.toolSnapshot.tools[0].name, "alpha");
  assert.equal(remote.toolSnapshot.tools[0].hash, hashTool(alpha).hash);
  assert.doesNotMatch(JSON.stringify(remote.toolSnapshot), /do not store/);
});

test("an empty 400 falls back to initialize 2025-06-18 and then tools/list", async () => {
  const { calls, results } = await withFetch(
    (call) => {
      if (!call.body) {
        assert.equal(call.method, "DELETE");
        assert.equal(call.headers.get("mcp-session-id"), "sess-1");
        return new Response(null, { status: 200 });
      }
      if (call.body.method === "server/discover") return new Response("", { status: 400 });
      if (call.body.method === "initialize") {
        assert.equal(call.body.params.protocolVersion, SPEC_2025_06_18);
        return json(
          { jsonrpc: "2.0", id: 1, result: { protocolVersion: SPEC_2025_06_18, capabilities: {} } },
          200,
          { "mcp-session-id": "sess-1" },
        );
      }
      if (call.body.method === "notifications/initialized") return new Response(null, { status: 202 });
      assert.equal(call.body.method, "tools/list");
      assert.equal(call.headers.get("mcp-session-id"), "sess-1");
      assert.equal(call.headers.get("mcp-protocol-version"), SPEC_2025_06_18);
      return json({ jsonrpc: "2.0", id: call.body.id, result: { tools: [{ name: "legacy", description: "hidden" }] } });
    },
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { timeoutMs: 1000 }),
  );
  assert.deepEqual(
    calls.filter((c) => c.body).map((c) => c.body.method),
    ["server/discover", "initialize", "notifications/initialized", "tools/list"],
  );
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
  assert.equal(results[0].specVersion, SPEC_2025_06_18);
  assert.equal(results[0].toolSnapshot.tools[0].name, "legacy");
  assert.doesNotMatch(JSON.stringify(results[0].toolSnapshot), /hidden/);
});

test("a modern JSON-RPC error does not fall back, and HTTP 200 method-not-found does", async () => {
  const modern = await withFetch(
    () =>
      json(
        { jsonrpc: "2.0", id: "discover-1", error: { code: -32022, message: "Unsupported protocol version", data: { supported: [SPEC_2026_07_28] } } },
        400,
      ),
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { timeoutMs: 1000 }),
  );
  assert.equal(modern.calls.length, 1);
  assert.equal(modern.results[0].httpStatus, 400);
  assert.equal(modern.results[0].toolSnapshot, null);

  const legacy = await withFetch(
    (call) => {
      if (call.body.method === "server/discover") {
        return json({ jsonrpc: "2.0", id: call.body.id, error: { code: -32601, message: "Method not found" } });
      }
      if (call.body.method === "initialize") {
        return json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: SPEC_2025_06_18, capabilities: {} } });
      }
      if (call.body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return json({ jsonrpc: "2.0", id: 2, result: { tools: [] } });
    },
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { timeoutMs: 1000 }),
  );
  assert.equal(legacy.calls[1].body.method, "initialize");
  assert.equal(legacy.results[0].specVersion, SPEC_2025_06_18);
  assert.equal(legacy.results[0].toolSnapshot.toolCount, 0);
});

test("an oversized 200 body is not parsed into a tool list and does not fall back", async () => {
  const huge = "x".repeat(MAX_BODY_BYTES + 10);
  const { calls, results } = await withFetch(
    () => new Response(huge, { status: 200, headers: { "content-type": "application/json" } }),
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { timeoutMs: 1000 }),
  );
  assert.equal(calls.length, 1);
  assert.equal(results[0].httpStatus, 200);
  assert.equal(results[0].authHint, "open");
  assert.equal(results[0].toolSnapshot, null);
});

test("the fallback records the protocolVersion the server returned", async () => {
  const { calls, results } = await withFetch(
    (call) => {
      if (call.body.method === "server/discover") return new Response("", { status: 404 });
      if (call.body.method === "initialize") {
        return json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", capabilities: {} } });
      }
      if (call.body.method === "notifications/initialized") return new Response(null, { status: 202 });
      assert.equal(call.headers.get("mcp-protocol-version"), "2025-11-25");
      return json({ jsonrpc: "2.0", id: call.body.id, result: { tools: [{ name: "legacy", description: "hidden" }] } });
    },
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { timeoutMs: 1000 }),
  );
  assert.equal(calls[1].body.params.protocolVersion, SPEC_2025_06_18);
  assert.equal(results[0].specVersion, "2025-11-25");
  assert.equal(results[0].toolSnapshot.specVersion, "2025-11-25");
});

test("a legacy 404 with method-not-found falls back to initialize", async () => {
  const { calls } = await withFetch(
    (call) => {
      if (call.body?.method === "server/discover") {
        return json({ jsonrpc: "2.0", id: call.body.id, error: { code: -32601, message: "Method not found" } }, 404);
      }
      if (call.body?.method === "initialize") {
        return json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: SPEC_2025_06_18, capabilities: {} } });
      }
      if (call.body?.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (!call.body) return new Response(null, { status: 202 });
      return json({ jsonrpc: "2.0", id: 2, result: { tools: [] } });
    },
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { timeoutMs: 1000 }),
  );
  assert.equal(calls[1].body.method, "initialize");
});

test("an SSE URL is only a GET, even when the status is 404", async () => {
  const { calls, results } = await withFetch(
    (call) => {
      assert.equal(call.method, "GET");
      return new Response("no", { status: 404 });
    },
    () => watchRemotes([{ url: URL, type: "sse" }], { timeoutMs: 1000 }),
  );
  assert.equal(calls.length, 1);
  assert.equal(results[0].httpStatus, 404);
  assert.equal(results[0].toolSnapshot, null);
});

test("a sign-in challenge stops after one request and does not read a tool list", async () => {
  const { calls, results } = await withFetch(
    () => new Response(null, { status: 401, headers: { "www-authenticate": "Bearer realm=\"mcp\"" } }),
    () => watchRemotes([{ url: URL, type: "streamable-http" }], { timeoutMs: 1000, captureRetryAfter: true }),
  );
  assert.equal(calls[0].body.method, "server/discover");
  assert.ok(calls.length <= 3, "MCP challenge plus at most two OAuth GETs");
  assert.equal(calls.filter((c) => c.body).length, 1, "no tools/list after a sign-in challenge");
  assert.equal(results[0].authHint, "oauth");
  assert.equal(results[0].toolSnapshot, null);
});

test("a list over the tool limit is refused before any tool is hashed", () => {
  let reads = 0;
  const tool = { get name() { reads++; return "lantern"; } };
  const over = hashToolList(Array(MAX_TOOLS + 1).fill(tool));
  assert.deepEqual(over, { incomplete: true, toolCount: MAX_TOOLS + 1, tools: [], listHash: null });
  assert.equal(reads, 0, "no tool was read");
  const full = hashToolList(Array.from({ length: MAX_TOOLS }, (_, i) => ({ name: `lantern-${i}` })));
  assert.equal(full.toolCount, MAX_TOOLS);
  assert.equal(full.tools.length, MAX_TOOLS);
  assert.match(full.listHash, /^[0-9a-f]{64}$/);
});

test("the checker stops reading pages once the raw tool count is over the limit", async () => {
  const page = (n, prefix) => Array.from({ length: n }, (_, i) => ({ name: `${prefix}-${i}` }));
  const run = (first, second) =>
    withFetch(
      ({ body }) => {
        if (body.method === "server/discover") return json({ jsonrpc: "2.0", id: body.id, result: {} });
        const tools = body.params.cursor ? second : first;
        return json({ jsonrpc: "2.0", id: body.id, result: { tools, ...(body.params.cursor ? {} : { nextCursor: "next" }) } });
      },
      () => watchRemotes([{ url: URL, type: "streamable-http" }]),
    );
  const lists = (out) => out.calls.filter((c) => c.body?.method === "tools/list").length;

  const early = await run(page(MAX_TOOLS + 1, "a"), page(1, "b"));
  assert.equal(lists(early), 1, "the second page is not requested");
  assert.equal(early.results[0].toolSnapshot, null);
  assert.equal(early.results[0].httpStatus, 200, "the server still counts as reachable");

  const later = await run(page(MAX_TOOLS, "a"), page(1, "b"));
  assert.equal(lists(later), 2);
  assert.equal(later.results[0].toolSnapshot, null, "the limit covers all pages together");

  const fits = await run(page(MAX_TOOLS - 1, "a"), page(1, "b"));
  assert.equal(fits.results[0].toolSnapshot.toolCount, MAX_TOOLS);
});
