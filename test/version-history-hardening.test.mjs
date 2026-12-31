import assert from "node:assert/strict";
import test from "node:test";
import { executeToolCall } from "../lib/core.mjs";

const name = "com.example/mistpear";
function page(version, nextCursor) {
  return { servers: [{ name, version }], metadata: { nextCursor } };
}

async function incomplete(t, pages, expected) {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json(pages[calls++] ?? null));
  const { result } = await executeToolCall("list_server_versions", { name });
  assert.equal(calls, pages.length);
  assert.ok(!result.isError);
  const { servers, total, truncated } = result.structuredContent;
  assert.equal(total, null);
  assert.equal(truncated, true);
  assert.deepEqual(servers.map((s) => s.version), expected);
}

for (const [label, body] of [
  ["failure", { ok: false }],
  ["failure with servers", { ok: false, ...page("1") }],
  ["error with servers", { error: "mistpear unavailable", ...page("1") }],
  ["null", null],
  ["missing servers", {}],
  ["missing version", { servers: [{ name, version: "1" }, { server: { name } }] }],
  ["empty version", page("")],
  ["numeric version", page(1)],
  ["invalid cursor", page("1", 42)],
]) {
  test(label + " on page one", (t) => incomplete(t, [body], []));
  test(label + " on page two", (t) => incomplete(t, [page("2", "a"), body], ["2"]));
}

test("immediate cursor repeat drops the repeated page", (t) =>
  incomplete(t, [page("2", "a"), page("1", "a")], ["2"]));

test("cursor cycle drops the page returning to the first cursor", (t) =>
  incomplete(t, [page("3", "a"), page("2", "b"), page("1", "a")], ["3", "2"]));

for (const rejects of [true, false]) {
  test("abort while page two " + (rejects ? "rejects" : "succeeds"), async (t) => {
    const controller = new AbortController();
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      if (++calls === 1) return Response.json(page("2", "a"));
      controller.abort();
      if (rejects) throw controller.signal.reason;
      return Response.json(page("1", null));
    });
    const { result } = await executeToolCall("list_server_versions", { name }, { signal: controller.signal });
    assert.equal(calls, 2);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Cancelled/);
  });
}
