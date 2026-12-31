import assert from "node:assert/strict";
import test from "node:test";
import { executeToolCall } from "../lib/core.mjs";

const name = "com.example/cloudplum";
function page(versions, nextCursor) {
  const servers = versions.map((version) => ({ server: { name, version: String(version) } }));
  return Response.json({ servers, metadata: { nextCursor } });
}

async function history(t, respond) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    calls.push(new URL(input));
    return respond(calls.length);
  });
  const { result } = await executeToolCall("list_server_versions", { name, limit: 100 });
  assert.ok(!result.isError);
  return { calls, ...result.structuredContent };
}

test("history follows an encoded cursor with the same name and filters", async (t) => {
  const cursor = "https://example.invalid/a+b?x=1&y=#";
  const result = await history(t, (n) => n === 1
    ? page(Array.from({ length: 100 }, (_, i) => 101 - i), cursor)
    : page([1]));
  assert.equal(result.total, 101);
  assert.equal(result.count, 100);
  assert.equal(result.truncated, true);
  assert.equal(result.calls.length, 2);
  const [first, second] = result.calls;
  assert.ok(decodeURIComponent(first.pathname).endsWith("/servers/" + name + "/versions"));
  assert.equal(second.pathname, first.pathname);
  assert.equal(second.origin, first.origin);
  assert.equal(first.searchParams.has("cursor"), false);
  assert.ok(second.search.includes("cursor=" + encodeURIComponent(cursor)));
  for (const url of result.calls) {
    assert.equal(url.searchParams.get("limit"), "100");
    assert.equal(url.searchParams.has("include_deleted"), false);
  }
});

for (const more of [true, false]) {
  test("page ten " + (more ? "leaves the total unknown" : "completes history"), async (t) => {
    const result = await history(t, (n) => page([11 - n], n < 10 || more ? String(n) : undefined));
    assert.equal(result.calls.length, 10);
    assert.equal(result.count, 10);
    assert.equal(result.total, more ? null : 10);
    assert.equal(result.truncated, more);
  });
}

test("later 404 keeps prior versions without a name search", async (t) => {
  const result = await history(t, (n) => n === 1 ? page([2], "next") : new Response(null, { status: 404 }));
  assert.equal(result.total, null);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.servers.map((s) => s.version), ["2"]);
  assert.equal(result.calls.length, 2);
});

test("first history page 422 returns an unknown total", async (t) => {
  const result = await history(t, () => new Response(null, { status: 422 }));
  assert.equal(result.total, null);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.servers, []);
});
