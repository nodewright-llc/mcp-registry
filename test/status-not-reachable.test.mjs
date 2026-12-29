// Map and About pages use "Not reachable" instead of "down" for visible server status.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import vm from "node:vm";

import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.parse("2026-12-29T21:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite unavailable (needs Node 22.13+)";

function fixture() {
  const d = createFakeD1(sqlite);
  const add = (slug, title, hint, state) => {
    const name = "com.example/" + slug;
    d.raw.prepare("INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, tier, opted_out, indexable, added_at) VALUES (?, ?, ?, 'An example MCP server.', 'example.com', 1, ',airtable,', '1.0.0', 1, 0, 1, ?)").run(name, slug, title, ago(72));
    d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at, state, last_auth_hint, last_http_status, last_checked_at, first_checked_at, last_ok_at, last_state_change_at) VALUES (?, ?, 'streamable-http', 'mcp.example.com', ?, ?, ?, ?, ?, ?, ?, ?)").run(
      name, "https://" + slug + ".example.com/mcp", ago(0.1), state, hint, hint === "oauth" ? 401 : 200,
      state === "unknown" ? null : ago(0.1), state === "unknown" ? null : ago(48), state === "up" ? ago(0.1) : null, ago(3),
    );
  };
  add("open--mcp", "Open", "open", "up");
  add("auth--mcp", "Auth", "oauth", "up");
  add("degraded--mcp", "Degraded", "open", "degraded");
  add("down--mcp", "Offline", "timeout", "down");
  add("unknown--mcp", "Unknown", null, "unknown");
  d.raw.prepare("INSERT INTO tool_changes (remote_id, server_name, seen_at, spec_version, change_type, tool_name, tool_hash, list_hash, tool_count) VALUES (1, 'com.example/open--mcp', ?, '2025-06-18', 'added', 'search', 'abc', 'def', 1)").run(ago(1));
  d.raw.prepare("INSERT INTO corrections (published_at, summary) VALUES (?, 'Corrected an example status.')").run(ago(2));
  const request = async (path) => {
    const res = await handleStatusRequest(new Request("https://mcp.nodewright.com" + path), { STATUS_DB: d }, { waitUntil() {} }, { now: () => NOW, cache: null });
    return { status: res.status, body: await res.text() };
  };
  return { d, request };
}

function decode(s) {
  return s
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => String.fromCodePoint(n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n)))
    .replace(/&(mdash|ndash|quot|apos|amp|lt|gt|nbsp);/g, (_, n) => ({ mdash: "\u2014", ndash: "\u2013", quot: '"', apos: "'", amp: "&", lt: "<", gt: ">", nbsp: " " })[n]);
}

// Text a visitor, assistive technology, search engine or sharing service reads.
function publicText(html) {
  const parts = [];
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const content = /\bcontent=(["'])(.*?)\1/is.exec(m[0]);
    if (content) parts.push(decode(content[2]));
  }
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    const walk = (v) => {
      if (typeof v === "string") parts.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(JSON.parse(m[1]));
  }
  for (const m of html.matchAll(/\s(?:aria-label|title|alt|placeholder|aria-description)=(["'])(.*?)\1/gis)) parts.push(decode(m[2]));
  parts.push(decode(html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, "\n")));
  // The map writes its tooltip and drawer status in the browser.
  const fill = /function fill\(panel, node\) \{[\s\S]*?\n\}/.exec(html);
  if (html.includes('<body class="map"')) assert.ok(fill, "map tooltip and drawer filler found");
  if (fill) {
    const signal = { dataset: {}, textContent: "" };
    const context = { panel: { querySelector: (sel) => (sel === ".signal" ? signal : { textContent: "" }) } };
    vm.runInNewContext(fill[0] + '\nfill(panel, { dataset: { state: "up", title: "Open", host: "example.com", category: "Other" } });', context);
    parts.push(signal.textContent);
  }
  return parts.join("\n");
}

function statusDown(text) {
  return [...text.matchAll(/(?<![\p{L}\p{N}_/.-])down(?![\p{L}\p{N}_/-]|\.[\p{L}\p{N}_/-])/giu)]
    .map((m) => text.slice(Math.max(0, m.index - 80), m.index + 80).replace(/\s+/g, " "));
}

test("rendered map and About pages use not reachable instead of down", { skip }, async () => {
  const { request } = fixture();
  const failures = [];
  for (const path of ["/status/map", "/status/about"]) {
    const { status, body } = await request(path);
    assert.equal(status, 200, path);
    let text = publicText(body);
    if (path === "/status/map") {
      const fill = /function fill\(panel, node\) \{[\s\S]*?\n\}/.exec(body);
      assert.ok(fill, "map tooltip and drawer filler found");
      const panels = [
        ["tooltip", /<div id="map-tip" hidden role="tooltip">([\s\S]*?)<\/div>/.exec(body)],
        ["drawer", /<dialog id="drawer" aria-labelledby="drawer-name">([\s\S]*?)<\/dialog>/.exec(body)],
      ];
      const node = /<a class="hb down"[^>]*>/.exec(body);
      assert.ok(node, "internal down CSS class remains");
      assert.match(node[0], /data-state="down"/);
      assert.match(node[0], /aria-label="[^"]*Not reachable[^"]*"/);
      for (const [name, panel] of panels) {
        assert.ok(panel, name + " panel found");
        const signal = { dataset: {}, textContent: "" };
        const context = { panel: { querySelector: (selector) => selector === ".signal" ? signal : {} } };
        vm.runInNewContext(fill[0] + '\nfill(panel, node);', Object.assign(context, {
          node: { dataset: { state: "down", title: "Offline", host: "mcp.example.com", category: "Other" } },
        }));
        assert.equal(signal.dataset.state, "down", name);
        for (const hit of statusDown(signal.textContent)) failures.push(path + " " + name + ": " + hit);
        if (signal.textContent !== "Not reachable" && !statusDown(signal.textContent).length) failures.push(path + " " + name + ": " + signal.textContent);

        for (const [state, label] of [["up", "Reachable"], ["degraded", "Degraded"], ["unknown", "Unknown"]]) {
          vm.runInNewContext(fill[0] + "\nfill(panel, node);", Object.assign(context, {
            node: { dataset: { state, title: "Example", host: "mcp.example.com", category: "Other" } },
          }));
          assert.equal(signal.textContent, label, name + " " + state);
          assert.equal(signal.dataset.state, state);
        }
        text += "\n" + panel[1].replace(/<[^>]+>/g, "\n");
      }
      assert.match(body, /<button type="button" class="pill" data-state="down" aria-pressed="false">(?:Not reachable|Down) <span>1<\/span><\/button>/);
      for (const key of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
        const meta = [...body.matchAll(/<meta\b[^>]*>/g)].map((m) => m[0]).find((m) => m.includes(key));
        assert.ok(meta, key);
        if (!decode(meta).includes("live reachable, degraded, not reachable and unknown status.")) failures.push(path + " " + key + ": " + decode(meta));
      }
    }
    for (const hit of statusDown(text)) failures.push(path + ": " + hit);
    for (const m of text.matchAll(/[\u2013\u2014]/g)) failures.push(path + ": dash near " + text.slice(Math.max(0, m.index - 60), m.index + 60));
  }
  assert.deepEqual(failures, []);
});

// SHA-256 hashes of the full responses from main at 62b63376 for this fixture.
const MAIN_OUTPUTS = {
  "/status/api/summary.json": "58a9d2be42aaaf228d4a4939259a48936829e5cc8576d6e206f5bb56aecc35a1",
  "/status/api/map.json": "7be2d1031569ad6cccdc4d30941f2b4ec0aab78af44811394f74edec1eee45fe",
  "/status/feeds/changes.json": "d70567314ac72b38f87c6636e42ab232eb122f8c4d04d6e35768739543338c5f",
  "/status/feeds/changes.atom": "3c11dd24e7ae6c2d5d0c3440341612c3e4e383c203cde4bbfdf6b8a85c39a76f",
  "/status/feeds/changes.rss": "c020a2be181070f15159a4a9136975228e752fd3a6902002358575e89d124e71",
};

test("API summaries and change feeds remain byte-identical to main", { skip }, async () => {
  const { request } = fixture();
  let sawDown = false;
  for (const [path, expected] of Object.entries(MAIN_OUTPUTS)) {
    const { status, body } = await request(path);
    assert.equal(status, 200, path);
    if (body.includes('"down"')) sawDown = true;
    assert.equal(createHash("sha256").update(body).digest("hex"), expected, path);
  }
  assert.ok(sawDown, "machine-readable output keeps the internal down value");
});
