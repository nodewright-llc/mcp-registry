import assert from "node:assert/strict";
import test from "node:test";
import { executeToolCall } from "../lib/core.mjs";

const full = "com.example/star-kit";
const item = (name) => ({ server: { name, version: "1", remotes: [] } });

function mockWorld(t, names = [full], missing = false) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.hostname !== "registry.modelcontextprotocol.io") return Response.json({});
    calls.push(url);
    if (url.pathname.endsWith("/servers")) {
      if (!names) return new Response(null, { status: 400 });
      return Response.json({ servers: names.map(item), metadata: { nextCursor: "next" } });
    }
    if (missing || !decodeURIComponent(url.pathname).includes("/servers/" + full + "/versions")) {
      return new Response(null, { status: 404 });
    }
    return Response.json(url.pathname.endsWith("/versions") ? { servers: [item(full)] } : item(full));
  });
  return calls;
}

async function call(tool, args, expected = "ok") {
  let info;
  const { result } = await executeToolCall(tool, args, { onToolResult: (value) => { info = value; } });
  const text = result.content[0].text;
  assert.equal(info.status, expected, text);
  if (expected === "ok") return info.payload;
  assert.doesNotMatch(text, /[\u2013\u2014]/);
  return text;
}

for (const tool of ["get_server", "list_server_versions", "check_server_health"]) {
  test(tool + " resolves a unique short name", async (t) => {
    const calls = mockWorld(t, [full, full, "other/star-kits"]);
    const result = await call(tool, { name: "star-kit", version: "1" });
    assert.equal(result.servers?.[0]?.name ?? result.name, full);
    assert.equal(calls.length, 3);
    assert.equal(calls[1].searchParams.get("search"), "star-kit");
    assert.equal(calls[1].searchParams.get("version"), "latest");
    if (tool !== "list_server_versions") assert.ok(calls[2].pathname.endsWith("/versions/1"));
  });
}

test("full names support case, separators and encoded slashes", async (t) => {
  mockWorld(t);
  for (const name of [full.toUpperCase(), "com.example%2fstar_kit", "com.example%2Fstar.kit"]) {
    assert.equal((await call("get_server", { name })).name, full);
  }
});

test("ambiguous names suggest three ranked choices", async (t) => {
  const calls = mockWorld(t, ["a/other", "c/star-kit-plus", "b/star-kit", "a/star-kit"]);
  const text = await call("get_server", { name: "star-kit" }, "not_found");
  assert.match(text, /Did you mean: a\/star-kit, b\/star-kit, c\/star-kit-plus\? Use the full registry name/);
  assert.equal(calls.length, 2);
});

for (const names of [[], null]) {
  test(names ? "no candidates" : "failed search", async (t) => {
    mockWorld(t, names);
    const text = await call("list_server_versions", { name: "absent" }, "not_found");
    assert.ok(text.endsWith("Server not found: absent."));
  });
}

test("missing version stays missing for exact and resolved names", async (t) => {
  const calls = mockWorld(t, [full], true);
  for (const name of [full, "star-kit"]) {
    assert.match(await call("get_server", { name, version: "2" }, "not_found"), /version 2.*Did you mean/);
  }
  assert.equal(calls.length, 5);
});

test("blank searches browse latest with a plain cursor and numeric string limit", async (t) => {
  const calls = mockWorld(t, Array(12).fill(full));
  for (const args of [{}, { query: "" }, { query: "  " }, { query: null }]) {
    const page = await call("search_servers", { ...args, limit: "10", cursor: "start" });
    assert.equal(page.count, 10);
    assert.equal(page.officialFor, null);
    assert.equal(page.nextCursor, "next");
    assert.deepEqual(Object.fromEntries(calls.at(-1).searchParams), {
      limit: "10", version: "latest", cursor: "start",
    });
  }
  assert.equal(calls.length, 4);
});

test("input errors include examples", async () => {
  for (const args of [{ query: "xy" }, { query: 7 }, { limit: "bad" }, { query: "abc", cursor: "ranked:x" }]) {
    assert.match(await call("search_servers", args, "input_error"), /Example: .*"query"/);
  }
  assert.match(await call("get_server", {}, "input_error"), /"name" is required.*Example:/);
});
