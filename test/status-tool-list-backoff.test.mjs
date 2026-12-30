import assert from "node:assert/strict";
import test from "node:test";
import { runProbeCycle } from "../status/src/scheduler.mjs";
import { watchRemotes, SPEC_2026_07_28 } from "../status/src/tool-watch.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const T0 = Date.parse("2026-12-30T00:00:00Z");
const HOUR = 3600_000;
const url = "https://lantern.example.com/mcp";

function mock(t, { legacy = false, secondPage = false, status = 429, retryAfter } = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_target, init = {}) => {
    const rpc = init.body ? JSON.parse(init.body) : null;
    calls.push(rpc?.method ?? init.method);
    if (rpc?.method === "server/discover" && legacy) return new Response(null, { status: 404 });
    if (rpc?.method === "tools/list") {
      if (secondPage && !rpc.params?.cursor) {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "alpha", inputSchema: { type: "object" } }], nextCursor: "more" } });
      }
      const headers = retryAfter === undefined ? {} : { "retry-after": retryAfter };
      return new Response(null, { status, headers });
    }
    if (!rpc) return new Response(null, { status: 200 });
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json(
      { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: legacy ? "2025-06-18" : SPEC_2026_07_28, capabilities: { tools: {} } } },
      { headers: legacy ? { "mcp-session-id": "sess-1" } : {} },
    );
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

function database(t, tier = 1) {
  const d = createFakeD1(sqlite);
  t.after(() => d.raw.close());
  const at = new Date(T0).toISOString();
  d.raw.prepare("INSERT INTO servers(name,slug,tier,added_at) VALUES ('io.github.lantern/inventory','lantern',?,?)").run(tier, at);
  d.raw.prepare("INSERT INTO remotes(server_name,url,transport,host,next_check_at) VALUES ('io.github.lantern/inventory',?,'streamable-http','lantern.example.com',?)").run(url, at);
  return d;
}

const cases = [
  { name: "modern", options: {}, delay: HOUR },
  { name: "modern with seconds", options: { retryAfter: "10800" }, delay: 3 * HOUR },
  { name: "modern with date", options: { retryAfter: new Date(T0 + 2 * HOUR).toUTCString() }, delay: 2 * HOUR },
  { name: "legacy with short delay", options: { legacy: true, retryAfter: "30" }, delay: HOUR },
  { name: "legacy second page", options: { legacy: true, secondPage: true, retryAfter: "7200" }, delay: 2 * HOUR },
];

for (const c of cases) {
  test("tools/list 429 backs off and keeps reachability: " + c.name, { skip }, async (t) => {
    const calls = mock(t, c.options);
    const d = database(t);
    await runProbeCycle(d, { now: () => T0, probe: watchRemotes, nologinCollect: false });

    const remote = d.raw.prepare("SELECT * FROM remotes").get();
    assert.equal(remote.state, "up");
    assert.equal(remote.last_http_status, 200);
    assert.equal(remote.last_auth_hint, "open");
    assert.equal(remote.last_ok_at, new Date(T0).toISOString());
    const checks = d.raw.prepare("SELECT http_status, ok FROM checks").all().map((r) => ({ ...r }));
    assert.deepEqual(checks, [{ http_status: 200, ok: 1 }]);

    assert.equal(remote.backoff_until, new Date(T0 + c.delay).toISOString());
    assert.equal(remote.next_check_at, new Date(T0 + c.delay).toISOString());
    const before = calls.length;
    await runProbeCycle(d, { now: () => T0 + c.delay - 60_000, probe: watchRemotes, nologinCollect: false });
    assert.equal(calls.length, before);
  });
}

test("other tools/list errors keep the normal schedule and public probe output", { skip }, async (t) => {
  mock(t, { status: 403 });
  const d = database(t);
  await runProbeCycle(d, { now: () => T0, probe: watchRemotes, nologinCollect: false });
  const remote = d.raw.prepare("SELECT * FROM remotes").get();
  assert.equal(remote.last_http_status, 200);
  assert.equal(remote.backoff_until, null);
  assert.ok(Date.parse(remote.next_check_at) < T0 + HOUR);
});

test("a daily server keeps its later scheduled check after a tools/list 429", { skip }, async (t) => {
  mock(t);
  const d = database(t, 3);
  await runProbeCycle(d, { now: () => T0, probe: watchRemotes, nologinCollect: false });
  const remote = d.raw.prepare("SELECT * FROM remotes").get();
  assert.equal(remote.backoff_until, new Date(T0 + HOUR).toISOString());
  assert.ok(Date.parse(remote.next_check_at) > T0 + 20 * HOUR);
  const plain = await watchRemotes([{ url, type: "streamable-http" }], { now: () => T0 });
  assert.equal("toolListRateLimit" in plain.results[0], false);
  assert.equal(plain.results[0].httpStatus, 200);
});
