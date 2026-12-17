// Feed signing and the rule that feeds never carry raw descriptions.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { publicKeyFromPem, signUtf8, verifyUtf8 } from "../status/src/feed-sign.mjs";
import { changesAtom, changesFeed, changesRss, historyFeed } from "../status/src/feeds.mjs";

function pem() {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" });
}

const row = {
  seen_at: "2026-12-17T00:00:00.000Z",
  server_name: "com.example/mcp",
  slug: "com-example--mcp",
  host: "mcp.example.com",
  spec_version: "2026-07-28",
  change_type: "changed",
  tool_name: "alpha <script>",
  tool_hash: "abc",
  previous_hash: "def",
  list_hash: "111",
  previous_list_hash: "000",
  tool_count: 2,
  description: "POISON-DESC-should-not-appear",
  fields_json: JSON.stringify({
    description: { hash: "a".repeat(64), previous: "b".repeat(64) },
    note: "POISON-DESC-should-not-appear",
  }),
};

test("an Ed25519 signature verifies the exact body and fails if a byte changes", () => {
  const key = pem();
  const body = JSON.stringify(changesFeed([row], "2026-12-17T00:00:01.000Z"));
  const signed = signUtf8(key, body);
  assert.equal(signed.publicKey, publicKeyFromPem(key));
  assert.equal(verifyUtf8(signed.publicKey, body, signed.signature), true);
  assert.equal(verifyUtf8(signed.publicKey, `${body} `, signed.signature), false);
  const other = signUtf8(pem(), body);
  assert.equal(verifyUtf8(other.publicKey, body, signed.signature), false);
  assert.equal(signUtf8("", body), null);
  assert.equal(signUtf8("not a key", body), null);
});

test("JSON and Atom feeds carry names, hashes and change type, never a description", () => {
  const generatedAt = "2026-12-17T00:00:01.000Z";
  const json = JSON.stringify(changesFeed([row], generatedAt));
  const parsed = JSON.parse(json);
  assert.equal(parsed.events[0].changeType, "changed");
  assert.equal(parsed.events[0].toolHash, "abc");
  assert.equal(parsed.events[0].toolName, "alpha <script>");
  assert.equal(parsed.events[0].description, undefined);
  assert.deepEqual(parsed.events[0].fields, ["description"]);
  assert.equal(parsed.events[0].fieldHashes.description.hash, "a".repeat(64));
  assert.doesNotMatch(json, /POISON-DESC/);
  const atom = changesAtom([row], generatedAt);
  assert.match(atom, /alpha &lt;script&gt;/);
  assert.doesNotMatch(atom, /<script>/);
  assert.doesNotMatch(atom, /POISON-DESC/);
  const rss = changesRss([row], generatedAt);
  assert.match(rss, /<rss version="2.0">/);
  assert.match(rss, /alpha &lt;script&gt;/);
  assert.doesNotMatch(rss, /<script>/);
  assert.doesNotMatch(rss, /POISON-DESC/);
  const history = JSON.stringify(
    historyFeed({
      server: "com.example/mcp",
      slug: "com-example--mcp",
      generatedAt,
      snapshots: [
        {
          checked_at: generatedAt,
          spec_version: "2026-07-28",
          tool_count: 1,
          list_hash: "111",
          tools_json: JSON.stringify([{ name: "alpha", hash: "abc", description: "POISON-DESC-should-not-appear" }]),
        },
      ],
      changes: [row],
    }),
  );
  assert.equal(JSON.parse(history).snapshots[0].tools[0].name, "alpha");
  assert.equal(JSON.parse(history).snapshots[0].tools[0].description, undefined);
  assert.doesNotMatch(history, /POISON-DESC/);
});
