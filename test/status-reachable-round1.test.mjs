// Fix round 1: rendered public status pages and metadata use the "Reachable" wording.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { handleMcpHttp } from "../remote/http.mjs";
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
  add("down--mcp", "Down", "timeout", "down");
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
  if (html.includes('<body class="map"')) assert.match(html, /"up":"Reachable"/);
  return parts.join("\n");
}

function statusUp(text) {
  // These ordinary phrases do not describe server status.
  const cleaned = text.replace(/\b(?:show|shows|shown|showing|set|sets|setting|sign|signed|signing|back|backed|picked|pick) up\b/gi, " ");
  const words = cleaned.replace(/\bup to (?:about )?\d/gi, " ");
  return [...words.matchAll(/(?<![\p{L}\p{N}_/.-])up(?![\p{L}\p{N}_/-]|\.[\p{L}\p{N}_/-])/giu)].map((m) => words.slice(Math.max(0, m.index - 80), m.index + 80).replace(/\s+/g, " "));
}

function statusDown(text) {
  return [...text.matchAll(/(?<![\p{L}\p{N}_/.-])down(?![\p{L}\p{N}_/-]|\.[\p{L}\p{N}_/-])/giu)].map((m) => text.slice(Math.max(0, m.index - 80), m.index + 80).replace(/\s+/g, " "));
}

test("rendered public status pages, homepage, metadata and llms.txt avoid old status words and have no dashes", { skip }, async () => {
  const { request } = fixture();
  const paths = [
    "/status", "/status/map", "/status/about", "/status/pricing", "/status/corrections",
    "/status/vendor/airtable", "/status/open--mcp", "/status/auth--mcp",
    "/status/degraded--mcp", "/status/down--mcp", "/status/unknown--mcp", "/status/does-not-exist",
  ];
  const failures = [];
  for (const path of paths) {
    const { status, body } = await request(path);
    assert.equal(status, path === "/status/does-not-exist" ? 404 : 200, path);
    const text = publicText(body);
    for (const hit of statusUp(text)) failures.push(path + ": " + hit);
    for (const m of text.matchAll(/[\u2013\u2014]/g)) failures.push(path + ": dash near " + text.slice(Math.max(0, m.index - 60), m.index + 60));
  }
  const llms = await handleMcpHttp(new Request("https://mcp.nodewright.com/llms.txt"));
  assert.equal(llms.status, 200, "/llms.txt");
  const llmsText = await llms.text();
  assert.match(llmsText, /^# NodeWright Registry/);
  for (const hit of [...statusUp(llmsText), ...statusDown(llmsText)]) failures.push("/llms.txt: " + hit);
  const homepage = await handleMcpHttp(new Request("https://mcp.nodewright.com/", {
    headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  }));
  assert.equal(homepage.status, 200, "/");
  assert.match(homepage.headers.get("content-type") || "", /text\/html/);
  const homeHtml = await homepage.text();
  for (const hit of statusUp(publicText(homeHtml))) failures.push("/: " + hit);
  const phrase = "Finds MCP servers from the official registry and shows whether they are reachable.";
  for (const pattern of [
    /<meta name="description" content="([^"]*)"/,
    /<meta property="og:description" content="([^"]*)"/,
    /<meta name="twitter:description" content="([^"]*)"/,
    /<p class="lede">([^<]*)<\/p>/,
  ]) {
    const value = decode(pattern.exec(homeHtml)?.[1] || "");
    if (!value.includes(phrase)) failures.push("/: unexpected homepage wording: " + value);
  }
  assert.deepEqual(failures, []);
});

test("leftover status check finds up at the end of a sentence and ignores internal identifiers", () => {
  for (const text of ["Server is up.", "Server is Up.", "Server is up. Next check soon.", 'He said "Server is up."', "(Server is up.)", "Server is up"]) {
    assert.equal(statusUp(text).length, 1, text);
  }
  for (const text of ["Server is down.", "Down", "live reachable, degraded, down and unknown status"]) {
    assert.equal(statusDown(text).length, 1, text);
  }
  assert.deepEqual(statusDown("download down.json /down down_count Not reachable"), []);
  for (const text of ["up.json", "state.up", "up-time", "up_count", "/up", "updates", "uptime", "backup.", "Good to sign up.", "Cached for up to 10 minutes.", "Cached for up to about 10 minutes.", "Server is Reachable."]) {
    assert.deepEqual(statusUp(text), [], text);
  }
});

test("llms.txt uses Reachable and includes the approved definition", async () => {
  const response = await handleMcpHttp(new Request("https://mcp.nodewright.com/llms.txt"));
  assert.equal(response.status, 200);
  const lines = (await response.text()).split("\n");
  const expected = [
    ["https://mcp.nodewright.com/", "Finds MCP servers from the official registry and shows whether they are reachable."],
    ["https://mcp.nodewright.com/status/about", "what reachable and not reachable mean"],
    ["https://mcp.nodewright.com/status/map", "live reachable, degraded, not reachable and unknown status."],
  ];
  for (const [url, wording] of expected) {
    const line = lines.find((l) => l.includes("](" + url + ")"));
    assert.ok(line, url);
    assert.ok(line.includes(wording), line);
    assert.doesNotMatch(line, /[\u2013\u2014]/);
  }
  assert.deepEqual(statusUp(lines.join("\n")), [], "/llms.txt");
  assert.deepEqual(statusDown(lines.join("\n")), [], "/llms.txt");
  const about = lines.find((l) => l.includes("](https://mcp.nodewright.com/status/about)"));
  assert.ok(about.includes("Reachable: Answered a basic request, including sign-in responses. We don't call tools."), about);
});

test("status, map and About search and sharing descriptions use consistent wording", { skip }, async () => {
  const { request } = fixture();
  const expected = {
    "/status": /Live uptime, latency, and tool-change tracking/,
    "/status/map": /live reachable, degraded, not reachable and unknown status\./,
    "/status/about": /what reachable and not reachable mean/,
  };
  for (const [path, pattern] of Object.entries(expected)) {
    const { status, body } = await request(path);
    assert.equal(status, 200, path);
    for (const key of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
      const metas = [...body.matchAll(/<meta\b[^>]*>/g)].map((m) => m[0]).filter((m) => m.includes(key));
      assert.equal(metas.length, 1, path + " " + key);
      const content = decode(/content="([^"]*)"/.exec(metas[0])[1]);
      assert.match(content, pattern, path + " " + key);
      assert.deepEqual(statusUp(content), [], path + " " + key);
    }
  }
});

// SHA-256 hashes of the full responses from main at 4b3dffa1 for this fixture.
const MAIN_OUTPUTS = {
  "/status/api/summary.json": "1093bc9553ce9851a0bbac67dbfbb611e5185a6152d6732f6034550e50e15863",
  "/status/api/map.json": "41e5ca615324df6eafed63d04b560dd580b9f6530bd417e386de911f03f12e4b",
  "/status/feeds/changes.json": "d70567314ac72b38f87c6636e42ab232eb122f8c4d04d6e35768739543338c5f",
  "/status/feeds/changes.atom": "3c11dd24e7ae6c2d5d0c3440341612c3e4e383c203cde4bbfdf6b8a85c39a76f",
  "/status/feeds/changes.rss": "c020a2be181070f15159a4a9136975228e752fd3a6902002358575e89d124e71",
};

// Verify and undo only the feed notice change and the added uptime fields.
function normalizeForHash(path, body) {
  if (path.startsWith("/status/feeds/changes.")) {
    const phrase = "Safety labels are what the server claims. We don't run tools to check them. Tool and input names are untrusted third-party text.";
    const notice = path.endsWith(".json") ? phrase : phrase.replace("'", "&apos;");
    assert.ok(body.includes(notice), path + " must contain the updated notice");
    return body.replace(notice, "Tool names are untrusted third-party text.");
  }
  if (path !== "/status/api/summary.json") return body;
  const data = JSON.parse(body);
  for (const row of data.servers) {
    for (const key of ["checks_7d", "checks_30d", "first_checked_at"]) {
      assert.ok(key in row, key);
      delete row[key];
    }
  }
  return JSON.stringify(data, null, 2);
}

test("API summaries and all three change feeds are byte-identical to main", { skip }, async () => {
  const { request } = fixture();
  const actual = {};
  for (const path of Object.keys(MAIN_OUTPUTS)) {
    const { status, body } = await request(path);
    assert.equal(status, 200, path);
    if (path.startsWith("/status/feeds/")) assert.match(body, /search/, path + " contains the change event");
    actual[path] = createHash("sha256").update(normalizeForHash(path, body)).digest("hex");
  }
  assert.deepEqual(actual, MAIN_OUTPUTS);
});
