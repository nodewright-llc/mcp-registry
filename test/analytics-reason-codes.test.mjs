import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { handleMcpHttp } from "../remote/http.mjs";
import { createAnalytics } from "../remote/analytics.mjs";

const ALLOWED = new Set([
  "ok", "zero_results", "missing_field", "invalid_type", "invalid_length", "invalid_value",
  "upstream_404_no_fallback_match", "ambiguous_name", "no_exact_match", "upstream_inconsistent_exact_match", "version_not_found",
  "fallback_failed", "registry_404", "registry_http_error", "registry_timeout", "registry_error",
  "cancelled", "internal_error", "deadline",
]);

const item = (name) => ({ server: { name, version: "1.0.0", remotes: [] } });

async function run(mock, fn) {
  const original = globalThis.fetch;
  const points = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname !== "registry.modelcontextprotocol.io") return Response.json({});
    return mock(url);
  };
  const analytics = createAnalytics({ writeDataPoint: (p) => points.push(p) }, { version: "test" });
  try {
    const http = async (name, args) => {
      const res = await handleMcpHttp(new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "cf-connecting-ip": "203.0.113.88",
          "user-agent": "MadeUpAgent/1.0",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }), { analytics });
      return (await res.json()).result;
    };
    await fn({ http, points });
  } finally {
    globalThis.fetch = original;
  }
}

function registry(names, { fallbackStatus = 0, missingVersion = false, more = false } = {}) {
  return (url) => {
    if (url.pathname.endsWith("/servers")) {
      if (fallbackStatus) return Response.json({ detail: "upstream problem" }, { status: fallbackStatus });
      const search = (url.searchParams.get("search") ?? "").toLowerCase();
      const servers = names.filter((n) => n.toLowerCase().includes(search)).map(item);
      return Response.json({ servers, metadata: more ? { nextCursor: "next" } : {} });
    }
    const path = decodeURIComponent(url.pathname);
    const found = names.find((n) => path.includes("/servers/" + n + "/versions"));
    if (!found || missingVersion) return Response.json({ detail: "Server not found" }, { status: 404 });
    return Response.json(path.endsWith("/versions") ? { servers: [item(found)] } : item(found));
  };
}

test("analytics appends a fixed reason code in blob5 and keeps the existing layout", async () => {
  const cases = [
    ["get_server", { name: "com.example/star-kit" }, ["com.example/star-kit"], {}, "ok", "ok"],
    ["get_server", {}, [], {}, "input_error", "missing_field"],
    ["get_server", { name: 7 }, [], {}, "input_error", "invalid_type"],
    ["search_servers", { query: 7 }, [], {}, "input_error", "invalid_type"],
    ["search_servers", { query: "ab" }, [], {}, "input_error", "invalid_length"],
    ["search_servers", { query: "star", cursor: "ranked:x" }, [], {}, "input_error", "invalid_value"],
    ["list_servers", { limit: 0 }, [], {}, "input_error", "invalid_value"],
    ["search_servers", { query: "moonbridge" }, [], {}, "ok", "zero_results"],
    ["get_server", { name: "moonbridge" }, [], {}, "not_found", "upstream_404_no_fallback_match"],
    ["get_server", { name: "star-kit" }, ["com.one/star-kit", "com.two/star-kit"], {}, "not_found", "ambiguous_name"],
    ["get_server", { name: "star-kit" }, ["com.one/star-kit"], { more: true }, "not_found", "ambiguous_name"],
    ["get_server", { name: "moonbridge" }, ["com.one/moonbridge-plus"], {}, "not_found", "no_exact_match"],
    ["get_server", { name: "com.example/star-kit", version: "9" }, ["com.example/star-kit"], { missingVersion: true }, "not_found", "version_not_found"],
    ["list_servers", {}, null, { fallbackStatus: 400 }, "registry_http_error", "registry_http_error"],
  ];
  for (const [tool, args, names, options, status, reason] of cases) {
    await run(registry(names ?? [], options), async ({ http, points }) => {
      await http(tool, args);
      assert.equal(points.length, 1, tool);
      assert.deepEqual(points[0].indexes, [tool]);
      assert.deepEqual(points[0].blobs, [tool, "", status, "test", reason], tool + " " + reason);
      assert.equal(points[0].doubles.length, 5);
    });
  }
});

test("a failed fallback search is recorded separately without changing the response", async () => {
  for (const tool of ["get_server", "list_server_versions", "check_server_health"]) {
    await run(registry([], { fallbackStatus: 400 }), async ({ http, points }) => {
      const result = await http(tool, { name: "com.example/moonbridge" });
      const expected = "Server not found: com.example/moonbridge" + (tool === "list_server_versions" ? "" : " (version latest)") + ". Use search_servers or list_servers to find the exact server name.";
      assert.equal(result.isError, true);
      assert.ok(result.content[0].text.endsWith(expected), result.content[0].text);
      assert.equal(points[0].blobs[2], "not_found");
      assert.equal(points[0].blobs[4], "fallback_failed");
    });
  }
  await run(registry([]), async ({ http, points }) => {
    await http("list_server_versions", { name: "com.example/moonbridge" });
    assert.equal(points[0].blobs[4], "upstream_404_no_fallback_match");
  });
});

test("analytics payload never contains input strings, and only closed reason codes are written", async () => {
  const marker = "zubberwhistle";
  const worlds = [
    registry(["com.example/" + marker]),
    registry([]),
    registry(["com.one/" + marker, "com.two/" + marker]),
    registry([], { fallbackStatus: 400 }),
  ];
  const calls = [
    ["search_servers", { query: marker }],
    ["search_servers", { query: marker.repeat(12) }],
    ["search_servers", { query: { [marker]: marker } }],
    ["search_servers", { query: marker, cursor: "ranked:" + marker }],
    ["get_server", { name: marker }],
    ["get_server", { name: "com.example/" + marker, version: marker + "-version" }],
    ["list_server_versions", { name: marker }],
    ["check_server_health", { name: marker }],
    ["list_servers", { namespace: marker + "/" + marker }],
    ["list_servers", { updated_since: marker }],
  ];
  const all = [];
  for (const world of worlds) {
    await run(world, async ({ http, points }) => {
      for (const [tool, args] of calls) await http(tool, args);
      all.push(...points);
    });
  }
  assert.equal(all.length, worlds.length * calls.length);
  const points = [];
  const analytics = createAnalytics({ writeDataPoint: (p) => points.push(p) }, { version: "test" });
  analytics.record({ tool: "get_server", status: "input_error", reasonCode: marker, args: { name: marker }, latencyMs: 0 });
  analytics.record({ tool: "get_server", status: "deadline", latencyMs: 0 });
  all.push(...points);
  assert.equal(points[0].blobs[4], "invalid_value");
  assert.equal(points[1].blobs[4], "deadline");

  const dump = JSON.stringify(all).toLowerCase();
  for (const value of [marker, "com.example", "203.0.113.88", "madeupagent"]) {
    assert.equal(dump.includes(value), false, "analytics contains a made-up input marker");
  }
  for (const point of all) assert.ok(ALLOWED.has(point.blobs[4]), String(point.blobs[4]));
});

test("a 404 from a search or list endpoint is recorded separately from a name lookup miss", async () => {
  for (const [tool, args] of [["search_servers", { query: "moonbridge" }], ["list_servers", {}]]) {
    await run(() => Response.json({ detail: "not found" }, { status: 404 }), async ({ http, points }) => {
      const result = await http(tool, args);
      assert.equal(result.isError, true);
      assert.equal(points[0].blobs[2], "not_found");
      assert.equal(points[0].blobs[4], "registry_404");
    });
  }
});

test("a direct 404 is inconsistent upstream data when fallback search returns the exact full name", async () => {
  const full = "com.example/moonbridge";
  for (const tool of ["get_server", "list_server_versions", "check_server_health"]) {
    await run((url) => {
      if (url.pathname.endsWith("/servers")) return Response.json({ servers: [item(full)], metadata: {} });
      return Response.json({ detail: "Server not found" }, { status: 404 });
    }, async ({ http, points }) => {
      const result = await http(tool, { name: full });
      assert.equal(result.isError, true);
      const expected = "Server not found: " + full + (tool === "list_server_versions" ? "" : " (version latest)") +
        ". Did you mean: " + full + "? Use the full registry name with get_server.";
      assert.ok(result.content[0].text.endsWith(expected), result.content[0].text);
      assert.equal(points[0].blobs[2], "not_found");
      assert.equal(points[0].blobs[4], "upstream_inconsistent_exact_match");
      assert.equal(JSON.stringify(points).includes("moonbridge"), false);
    });
  }
});

test("every reason-code documentation row is a complete table row", async () => {
  const { REASON_CODES } = await import("../remote/analytics.mjs");
  const doc = readFileSync(new URL("../docs/analytics.md", import.meta.url), "utf8");
  for (const code of REASON_CODES) {
    const row = doc.split("\n").find((line) => line.startsWith("| ") && line.split("|")[1].includes("`" + code + "`"));
    assert.ok(row, "missing docs row for " + code);
    assert.match(row, /^\| .* \| .* \|$/, "malformed docs row for " + code);
  }
});

test("encoded names are not inconsistent unless the decoded full name itself returned 404", async () => {
  const full = "com.example/moonbridge";
  const encoded = "com.example%2Fmoonbridge";
  const cases = [
    { names: [full, "com.example/Moonbridge"], more: false, args: { name: encoded }, reason: "ambiguous_name" },
    { names: [full], more: true, args: { name: encoded }, reason: "ambiguous_name" },
    { names: [full], more: true, args: { name: encoded, version: "9" }, reason: "ambiguous_name" },
    { names: [full], more: false, args: { name: encoded }, reason: "upstream_inconsistent_exact_match" },
    { names: [full], more: false, args: { name: full, version: "9" }, reason: "version_not_found" },
  ];
  for (const c of cases) {
    await run((url) => {
      if (url.pathname.endsWith("/servers")) {
        return Response.json({ servers: c.names.map(item), metadata: c.more ? { nextCursor: "next" } : {} });
      }
      return Response.json({ detail: "Server not found" }, { status: 404 });
    }, async ({ http, points }) => {
      const result = await http("get_server", c.args);
      assert.equal(result.isError, true);
      assert.equal(points[0].blobs[4], c.reason);
    });
  }
});
