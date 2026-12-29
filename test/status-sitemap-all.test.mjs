import assert from "node:assert/strict";
import test from "node:test";
import { handleStatusRequest, sitemapStatus } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const ORIGIN = "https://mcp.nodewright.com";
const T0 = Date.parse("2026-12-28T12:00:00.000Z");
const HOUR = 3600_000;
const ago = (h) => new Date(T0 - h * HOUR).toISOString();
const locs = (xml) => xml.split("<loc>").slice(1).map((part) => part.split("</loc>")[0]);
const fixed = ["/status", "/status/map", "/status/about", "/status/corrections", "/status/pricing"].map((p) => ORIGIN + p);

test("sitemap lists every indexable server even beyond 1,000", () => {
  const servers = Array.from({ length: 1100 }, (_, i) => ({ slug: "example-" + i, indexable: true }));
  servers.push({ slug: "hidden", indexable: false });
  servers.push({ slug: "opted", indexable: true, opted_out: 1 });
  servers[0].vendor_keys = ",stripe,";
  servers[1099].vendor_keys = ",github,";
  const listed = locs(sitemapStatus(servers));
  const expected = [
    ...fixed,
    ...servers.slice(0, 1100).map((s) => ORIGIN + "/status/" + s.slug),
    ORIGIN + "/status/vendor/github",
    ORIGIN + "/status/vendor/stripe",
  ];
  assert.equal(listed.length, expected.length);
  assert.deepEqual([...listed].sort(), expected.sort());
});

test("every freshly generated sitemap server page is index,follow, including pages that just reached 24 h", { skip }, async () => {
  const db = createFakeD1(sqlite);
  const addS = db.raw.prepare(
    "INSERT INTO servers (name, slug, description, vendor_keys, tier, opted_out, added_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const addR = db.raw.prepare(
    "INSERT INTO remotes (server_name, url, transport, host, next_check_at, state, first_checked_at, last_checked_at) VALUES (?, ?, 'streamable-http', ?, ?, 'up', ?, ?)",
  );
  const good = "An example MCP server with a sufficiently long description.";
  function add(slug, { tier = 2, description = good, first = 48, opted = 0, removed = null, vendor = "", name = "com.example/" + slug } = {}) {
    addS.run(name, slug, description, vendor, tier, opted, ago(72), removed);
    addR.run(name, "https://" + slug + ".example.com/mcp", slug + ".example.com", ago(0), ago(first), ago(0));
  }
  db.raw.exec("BEGIN");
  add("early-new", { tier: 1, first: 24 });
  const bulk = Array.from({ length: 1005 }, (_, i) => "server-" + String(i).padStart(4, "0"));
  bulk.forEach((slug, i) => add(slug, { vendor: i === 0 ? ",stripe," : "" }));
  add("short", { tier: 1, description: "short" });
  add("too-new", { tier: 1, first: 23.99 });
  add("tier-three", { tier: 3, vendor: ",figma," });
  add("opted-out", { opted: 1 });
  add("removed", { removed: ago(1) });
  add("x-ads-mcp-pinned", { tier: 3, name: "x-ads-mcp-pinned" });
  // The stored daily flag can be stale; the live rule decides.
  db.raw.prepare("UPDATE servers SET indexable = 1 WHERE slug IN ('short', 'too-new', 'tier-three', 'x-ads-mcp-pinned')").run();
  db.raw.exec("COMMIT");

  const get = (path) => handleStatusRequest(new Request(path.startsWith("http") ? path : ORIGIN + path), { STATUS_DB: db }, null, { now: () => T0, cache: null });
  const res = await get("/sitemap-status.xml");
  assert.equal(res.status, 200);
  const xml = await res.text();
  const listed = locs(xml);
  assert.equal(new Set(listed).size, listed.length, "no duplicate URLs");
  assert.equal(listed.length, fixed.length + 1 + bulk.length + 1, "all indexable pages are listed");
  assert.deepEqual(
    [...listed].sort(),
    [...fixed, ORIGIN + "/status/early-new", ...bulk.map((s) => ORIGIN + "/status/" + s), ORIGIN + "/status/vendor/stripe"].sort(),
  );
  assert.ok(listed.length < 50000);
  assert.ok(Buffer.byteLength(xml) < 50 * 1024 * 1024);

  for (const slug of ["early-new", "server-0999", "server-1000", "server-1004"]) {
    const page = await get("/status/" + slug);
    assert.equal(page.status, 200, slug);
    assert.match(await page.text(), /<meta name="robots" content="index,follow">/, slug);
  }
  for (const url of [...fixed, ORIGIN + "/status/vendor/stripe"]) {
    const page = await get(url);
    assert.equal(page.status, 200, url);
    assert.match(await page.text(), /<meta name="robots" content="index,follow">/, url);
  }
  for (const slug of ["short", "too-new", "tier-three", "x-ads-mcp-pinned"]) {
    const page = await get("/status/" + slug);
    assert.equal(page.status, 200, slug);
    assert.match(await page.text(), /<meta name="robots" content="noindex,follow">/, slug);
  }
});
