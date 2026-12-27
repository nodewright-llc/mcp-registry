import assert from "node:assert/strict";
import test from "node:test";
import { executeToolCall, UNTRUSTED_THIRD_PARTY_LABEL } from "../server.mjs";
import { toListRelease } from "../lib/core.mjs";
import { metadataOf } from "../status/src/daily.mjs";
import { tierFor } from "../status/src/classify.mjs";
import { buildSeedSql, trackedEntry } from "../scripts/seed-tracked.mjs";

const name = "io.github.nodewright-llc/mcp-registry";
const url = "https://github.com/nodewright-llc/mcp-registry";
const other = "https://github.com/zorp/x";
const item = (name, url) => ({ server: { name, version: "1.0.0", repository: { url } } });

function flagged(entry) {
  assert.equal(entry.repoOwnerMatch, false);
  assert.equal(entry.repoOwnerNote, "repo owner differs from namespace owner; may be an org split or rename");
}

function unflagged(entry) {
  assert.equal("repoOwnerMatch" in entry, false);
  assert.equal("repoOwnerNote" in entry, false);
}

test("matching or unknown owners leave release fields unchanged", () => {
  for (const entry of [
    item(name, url), item("io.github.NodeWright-LLC/x", "https://github.com/nodewright-llc/x"),
    item(name), item(name, "https://gitlab.com/other/x"), item(name, "https://github.com.evil.test/zorp/x"),
    item(name, "https://notgithub.com/zorp/x"), item(name, "https://github.com//x"),
    item(name, "https://github.com/x"), item("com.zibble/x", other),
  ]) unflagged(toListRelease(entry));
});

test("GitHub repository URL variants compare the first path segment", () => {
  for (const link of [
    other, "git+https://github.com/zorp/x.git", "http://WWW.GitHub.com/zorp/x/",
    "git://github.com/zorp/x", "ssh://git@github.com/zorp/x", "git@github.com:zorp/x.git",
    "https://github.com/zorp/x/tree/main?q=zip#zap",
  ]) {
    flagged(toListRelease(item(name, link)));
    unflagged(toListRelease(item("io.github.Zorp/x", link)));
  }
});

async function call(tool, args) {
  const { result } = await executeToolCall(tool, args);
  const text = result.content[0].text;
  assert.equal(result.isError, false, text);
  return JSON.parse(text.slice(UNTRUSTED_THIRD_PARTY_LABEL.length + 1));
}

test("ranked and plain search block mismatches and never grant official by repository", async (t) => {
  const bad = item("io.github.nodewright-llc/nodewright", other);
  const attacker = item("io.github.attacker/foo", url);
  const servers = [bad, attacker, item(name, url)];
  t.mock.method(globalThis, "fetch", async () => Response.json({ servers, metadata: {} }));
  for (const cursor of [undefined, "io.github.fizz/blip"]) {
    const page = await call("search_servers", { query: "nodewright", cursor });
    assert.equal(page.servers[0].name, name);
    assert.equal(page.servers[0].official, true);
    unflagged(page.servers[0]);
    for (const entry of [bad, attacker]) {
      const hit = page.servers.find((r) => r.name === entry.server.name);
      assert.equal(hit.official, false);
      flagged(hit);
    }
  }
});

test("health, get, list and versions expose the mismatch", async (t) => {
  const entry = item(name, other);
  t.mock.method(globalThis, "fetch", async (input) => {
    const path = new URL(String(input)).pathname;
    return Response.json(path.endsWith("/latest") ? entry : { servers: [entry], metadata: {} });
  });
  const health = await call("check_server_health", { name });
  assert.equal(health.official, false);
  assert.deepEqual(health.officialVendors, []);
  flagged(health);
  flagged(await call("get_server", { name }));
  flagged((await call("list_servers", {})).servers[0]);
  flagged((await call("list_server_versions", { name })).servers[0]);
});

test("status metadata, tiers and seed SQL deny mismatched vendor ownership", () => {
  for (const link of [other, "git@github.com:zorp/x"]) {
    const entry = item(name, link);
    entry.server.remotes = [{ type: "streamable-http", url: "https://example.com/mcp" }];
    const m = metadataOf(entry);
    assert.equal(m.official, 0);
    assert.equal(m.vendor_keys, "");
    assert.equal(tierFor(entry, Date.now()), 3);
    const tracked = trackedEntry(entry, 3, "discovery");
    assert.doesNotMatch(buildSeedSql({ servers: [tracked] }, "2026-01-01"), /,nodewright,/);
    entry.server.repository.url = url;
    assert.equal(tierFor(entry, Date.now()), 1);
  }
});
