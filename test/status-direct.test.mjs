import test from "node:test";
import assert from "node:assert/strict";
import { discoverServers } from "../status/src/daily.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const now = Date.parse("2027-01-12T12:00:00Z");
const http = (url) => ({ type: "streamable-http", url });
const direct = [
  { name: "com.notion/mcp", remotes: [http("https://mcp.notion.com/mcp"), { type: "sse", url: "https://mcp.notion.com/sse" }] },
  { name: "com.supabase/mcp", remotes: [http("https://mcp.supabase.com/mcp")] },
  { name: "com.vercel/vercel-mcp", remotes: [http("https://mcp.vercel.com")] },
  { name: "io.elevenlabs/mcp", remotes: [http("https://api.us.elevenlabs.io/v1/mcp")] },
  { name: "io.github.opus-pro/opusclip", remotes: [http("https://mcp.opus.pro/mcp")] },
];
const general = ["amber", "birch", "cedar"].map((word) => ({
  name: "com." + word + "/mcp", remotes: [http("https://" + word + ".example.com/mcp")],
}));
const entry = (server) => ({ server, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } } });

async function run(t, used, page, expected) {
  const d = createFakeD1(sqlite);
  const db = d.db ?? d;
  db.raw.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('discover_day', '2027-01-12'), ('discover_day_count', ?)").run(String(used));
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/servers")) return Response.json({ servers: page.map(entry), metadata: {} });
    const server = direct.find(({ name }) => path.endsWith("/servers/" + encodeURIComponent(name) + "/versions/latest"));
    return server ? Response.json(entry(server)) : new Response(null, { status: 404 });
  });
  const result = await discoverServers(db, now, { pinnedXAds: false });
  assert.equal(result.inserted, expected.length);
  assert.equal(db.raw.prepare("SELECT value FROM meta WHERE key = 'discover_day_count'").get().value, String(used + expected.length));
  const rows = db.raw.prepare("SELECT server_name, url, transport FROM remotes").all();
  assert.deepEqual(rows.map((r) => [r.server_name, r.url, r.transport]).sort(),
    expected.flatMap(({ name, remotes }) => remotes.map(({ url, type }) => [name, url, type])).sort());
}

test("direct discovery tracks five servers once and reserves their URLs", { skip: !sqlite }, async (t) => {
  await run(t, 0, [direct[0], { ...general[0], remotes: direct[1].remotes }, general[1]], [...direct, general[1]]);
});

test("direct servers take the last three slots before general discovery", { skip: !sqlite }, async (t) => {
  await run(t, 2997, general, direct.slice(0, 3));
});

test("exhausted daily cap blocks direct and general discovery", { skip: !sqlite }, async (t) => {
  await run(t, 3000, general, []);
});

test("a 429 stops direct lookups but general discovery continues", { skip: !sqlite }, async (t) => {
  const d = createFakeD1(sqlite);
  const paths = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/servers")) return Response.json({ servers: [entry(general[0])], metadata: {} });
    paths.push(path);
    return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
  });
  const result = await discoverServers(d.db ?? d, now, { pinnedXAds: false });
  assert.equal(paths.length, 3);
  assert.equal(new Set(paths).size, 1);
  assert.equal(result.inserted, 1);
});
