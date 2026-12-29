// Loose server-name lookup on not_found, and tolerant search_servers input.
// Example names are made up. The registry mock does a case-insensitive
// substring match on the search parameter, like the official registry.

import assert from "node:assert/strict";
import test from "node:test";
import { executeToolCall } from "../lib/core.mjs";

const full = "com.example/star-kit";
const item = (name) => ({ server: { name, version: "1", remotes: [] } });

// options.pages: array of pages of names for search results (pagination).
// options.retryStatus: status returned when looking up the resolved full name.
function mockWorld(t, names = [full], options = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.hostname !== "registry.modelcontextprotocol.io") return Response.json({});
    calls.push(url);
    if (url.pathname.endsWith("/servers")) {
      if (!names) return new Response(null, { status: 400 });
      const search = (url.searchParams.get("search") ?? "").toLowerCase();
      const hits = names.filter((name) => name.toLowerCase().includes(search));
      if (options.pages) {
        const index = Number(url.searchParams.get("cursor") ?? "0");
        const page = options.pages[index] ?? [];
        const more = index + 1 < options.pages.length;
        return Response.json({ servers: page.map(item), metadata: more ? { nextCursor: String(index + 1) } : {} });
      }
      return Response.json({ servers: hits.map(item), metadata: {} });
    }
    const path = decodeURIComponent(url.pathname);
    const listed = (names ?? []).find((name) => path.includes("/servers/" + name + "/versions"));
    if (!listed || options.missingVersion) return new Response(null, { status: 404 });
    if (options.retryStatus) return new Response(JSON.stringify({ detail: "slow down" }), { status: options.retryStatus });
    return Response.json(path.endsWith("/versions") ? { servers: [item(listed)] } : item(listed));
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
    const calls = mockWorld(t, [full, "other/star-kits"]);
    const result = await call(tool, { name: "star-kit", version: "1" });
    assert.equal(result.servers?.[0]?.name ?? result.name, full);
    assert.ok(calls.some((url) => url.searchParams.get("search") === "star-kit"));
    const retry = calls.at(-1);
    assert.ok(decodeURIComponent(retry.pathname).includes("/servers/" + full + "/versions"));
    if (tool !== "list_server_versions") assert.ok(retry.pathname.endsWith("/versions/1"));
  });
}

test("full names support case, separators and encoded slashes", async (t) => {
  mockWorld(t);
  for (const name of [full.toUpperCase(), "COM.EXAMPLE%2FSTAR-KIT", "STAR-KIT"]) {
    assert.equal((await call("get_server", { name })).name, full, name);
  }
  // Separator differences are suggested, never resolved silently.
  for (const name of ["com.example%2fstar_kit", "star_kit", "star.kit"]) {
    assert.match(await call("get_server", { name }, "not_found"), /Did you mean: com\.example\/star-kit/, name);
  }
});

test("a mixed-separator twin from another publisher is never resolved silently", async (t) => {
  // The registry holds a/star-kit-pro and b/star_kit-pro; substring search for
  // the hyphen spelling only returns the first, so uniqueness is unprovable.
  mockWorld(t, ["a/star-kit-pro"]);
  const text = await call("check_server_health", { name: "star_kit_pro" }, "not_found");
  assert.match(text, /Did you mean: a\/star-kit-pro/);
});

test("a different publisher namespace is never resolved silently", async (t) => {
  mockWorld(t, ["com-example/star-kit"]);
  const text = await call("get_server", { name: "com.example/star-kit" }, "not_found");
  assert.match(text, /Did you mean: com-example\/star-kit\?/);
});

test("a leftover cursor after the last read page blocks resolving", async (t) => {
  // Page 1 has one match, page 2 has none, and page 3 (never read) has a twin
  // from another publisher. The unread page means uniqueness is not proven.
  mockWorld(t, [full], { pages: [[full], ["other/unrelated"], ["other/star-kit"]] });
  const text = await call("get_server", { name: "star-kit" }, "not_found");
  assert.match(text, /Did you mean/);
});

test("ambiguous names suggest three ranked choices", async (t) => {
  mockWorld(t, ["a/other", "c/star-kit-plus", "b/star-kit", "a/star-kit"]);
  const text = await call("get_server", { name: "star-kit" }, "not_found");
  assert.match(text, /Did you mean: a\/star-kit, b\/star-kit, c\/star-kit-plus\? Use the full registry name/);
});

test("a match is not resolved when more candidate pages exist", async (t) => {
  mockWorld(t, [full], { pages: [[full], ["other/star-kit"]] });
  const text = await call("get_server", { name: "star-kit" }, "not_found");
  assert.match(text, /Did you mean/);
});

for (const names of [[], null]) {
  test(names ? "no candidates" : "failed search", async (t) => {
    mockWorld(t, names);
    const text = await call("list_server_versions", { name: "absent" }, "not_found");
    assert.ok(text.endsWith("Server not found: absent. Use search_servers or list_servers to find the exact server name."));
  });
}

test("missing version stays missing for exact and resolved names", async (t) => {
  mockWorld(t, [full], { missingVersion: true });
  const exact = await call("get_server", { name: full, version: "2" }, "not_found");
  assert.match(exact, /version 2/);
  assert.match(exact, /Use list_server_versions/);
  assert.doesNotMatch(exact, /Did you mean/);
  const loose = await call("get_server", { name: "star-kit", version: "2" }, "not_found");
  assert.match(loose, /version 2/);
  assert.match(loose, /Use list_server_versions/);
  assert.doesNotMatch(loose, /Did you mean/);
});

test("a registry failure on the resolved retry is not reported as not found", async (t) => {
  mockWorld(t, [full], { retryStatus: 400 });
  await call("get_server", { name: "star-kit" }, "registry_http_error");
});

test("blank searches browse latest with a plain cursor and numeric string limit", async (t) => {
  const calls = mockWorld(t, Array(12).fill(full));
  for (const args of [{}, { query: "" }, { query: "  " }, { query: null }]) {
    const page = await call("search_servers", { ...args, limit: "10" });
    assert.equal(page.count, 10);
    assert.equal(page.officialFor, null);
    assert.equal(calls.at(-1).searchParams.get("limit"), "10");
    assert.equal(calls.at(-1).searchParams.has("search"), false);
  }
});

test("input errors include examples", async () => {
  for (const args of [{ query: "xy" }, { query: 7 }, { limit: "bad" }, { query: "abc", cursor: "ranked:x" }]) {
    assert.match(await call("search_servers", args, "input_error"), /Example: .*"query"/);
  }
  assert.match(await call("get_server", {}, "input_error"), /"name" is required.*Example:/);
});
