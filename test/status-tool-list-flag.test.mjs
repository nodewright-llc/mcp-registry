// PR B: a free "tool list" flag per server, from data the checker already
// stores (remotes.tools_checked_at, last_checked_at, last_auth_hint). No new
// probes and no migration.
import assert from "node:assert/strict";
import test from "node:test";

import { renderOverview, renderServerPage, toolListFlag } from "../status/src/pages.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { createFakeD1, loadSqlite } from "../status/testing/fake-d1.mjs";

const NOW = Date.now();
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();

function remote(extra = {}) {
  return {
    id: 1,
    url: "https://mcp.example.com/mcp",
    transport: "streamable-http",
    host: "mcp.example.com",
    effective: "up",
    state: "up",
    last_auth_hint: "open",
    last_http_status: 200,
    last_checked_at: ago(0.1),
    first_checked_at: ago(48),
    tools_checked_at: null,
    list_hash: null,
    consecutive_failures: 0,
    ...extra,
  };
}

test("toolListFlag reads the stored tool-list time against the latest check", () => {
  assert.equal(typeof toolListFlag, "function");
  // Latest check read the list.
  assert.equal(toolListFlag({ remotes: [remote({ tools_checked_at: ago(0.1), list_hash: "abc" })] }), "Tool list read");
  // A list was read before, but not on the latest check.
  assert.equal(toolListFlag({ remotes: [remote({ tools_checked_at: ago(30), list_hash: "abc" })] }), "Tool list not read on last check");
  // Sign-in wall: no anonymous tool list.
  assert.equal(toolListFlag({ remotes: [remote({ last_auth_hint: "oauth", last_http_status: 401 })] }), "Sign-in required, tools not read");
  assert.equal(toolListFlag({ remotes: [remote({ last_auth_hint: "auth_required", last_http_status: 403 })] }), "Sign-in required, tools not read");
  // Never read, no sign-in.
  assert.equal(toolListFlag({ remotes: [remote({ effective: "down", state: "down", last_auth_hint: "timeout" })] }), "Tool list not read on last check");
  // Several endpoints: one readable list is enough.
  assert.equal(
    toolListFlag({ remotes: [remote({ last_auth_hint: "oauth" }), remote({ id: 2, tools_checked_at: ago(0.1), list_hash: "abc" })] }),
    "Tool list read",
  );
  // No endpoints at all.
  assert.equal(toolListFlag({ remotes: [] }), null);
});

test("server page shows the tool list flag under the status line", () => {
  const server = {
    name: "com.example/mcp", slug: "com-example--mcp", title: "Example", description: "An example MCP server.",
    publisher: "example.com", official: 0, vendor_keys: "", tier: 1, opted_out: 0,
  };
  const html = renderServerPage({ server, remotes: [remote({ tools_checked_at: ago(0.1), list_hash: "abc" })], stats: new Map(), daily: new Map(), state: "up", nowMs: NOW }).html;
  assert.match(html, /<p class="muted tool-flag">Tool list read<\/p>/);
  const signin = renderServerPage({ server, remotes: [remote({ last_auth_hint: "oauth", last_http_status: 401 })], stats: new Map(), daily: new Map(), state: "up", nowMs: NOW }).html;
  assert.match(signin, /Sign-in required, tools not read/);
});

test("overview stays unchanged: the flag lives on each server page only", () => {
  const html = renderOverview({
    servers: [{
      name: "com.example/down", slug: "com-example--down", title: "Down Example", description: "An example.", publisher: "example.com",
      official: 0, vendor_keys: "", tier: 1, opted_out: 0, state: "down", authHint: null, lastChecked: ago(0.1), lastChange: ago(2), indexable: true,
      remotes: [remote({ effective: "down", state: "down", last_auth_hint: "timeout" })],
    }],
    nowMs: NOW,
  }).html;
  assert.doesNotMatch(html, /tool-flag/);
  assert.match(html, /<td class="s s-down">Not reachable<td>/);
});

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite unavailable (needs Node 22.13+)";

test("routes load the stored tool-list time for the server page only", { skip }, async () => {
  const d = createFakeD1(sqlite);
  const at = ago(0.1);
  const add = (name, slug, hint, status, state, toolsAt) => {
    d.raw.prepare("INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, tier, opted_out, added_at) VALUES (?, ?, ?, 'An example MCP server.', 'example.com', 0, '', '1.0.0', 1, 0, ?)").run(name, slug, slug, ago(72));
    d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)").run(name, "https://" + slug + ".example.com/mcp", slug + ".example.com", at);
    d.raw.prepare("UPDATE remotes SET state = ?, last_auth_hint = ?, last_http_status = ?, last_checked_at = ?, first_checked_at = ?, last_state_change_at = ?, tools_checked_at = ?, list_hash = ? WHERE server_name = ?").run(state, hint, status, at, ago(48), ago(3), toolsAt, toolsAt ? "abc" : null, name);
  };
  add("com.example/read", "com-example--read", "open", 200, "degraded", at);
  add("com.example/auth", "com-example--auth", "oauth", 401, "down", null);
  const env = { STATUS_DB: d };
  const get = async (path) => (await handleStatusRequest(new Request("https://mcp.nodewright.com" + path), env, { waitUntil() {} }, { now: () => NOW, cache: null })).text();
  assert.doesNotMatch(await get("/status"), /tool-flag/);
  assert.match(await get("/status/com-example--read"), /Tool list read/);
  assert.match(await get("/status/com-example--auth"), /Sign-in required, tools not read/);
  // API is unchanged: no flag field.
  const api = JSON.parse(await get("/status/api/summary.json"));
  for (const s of api.servers) assert.ok(!("tool_list" in s) && !("toolListFlag" in s));
});


const APPROVED_FLAGS = ["Tool list read", "Tool list not read on last check", "Sign-in required, tools not read"];
const flagServer = {
  name: "com.example/mcp", slug: "com-example--mcp", title: "Example", description: "An example MCP server.",
  publisher: "example.com", official: 0, vendor_keys: "", tier: 1, opted_out: 0,
};
const pageFor = (remotes, state = "up") =>
  renderServerPage({ server: flagServer, remotes, stats: new Map(), daily: new Map(), state, nowMs: NOW }).html;
const flagsIn = (html) => [...html.matchAll(/<p class="muted tool-flag">([^<]*)<\/p>/g)].map((m) => m[1]);
const at = NOW;
const checkedAt = new Date(at - 6 * 60_000).toISOString();
const endpoint = (id, extra = {}) => remote({ id, url: "https://mcp" + id + ".example.com/mcp", last_checked_at: checkedAt, ...extra });

test("mixed endpoints use the best endpoint instead of one endpoint's sign-in", () => {
  const signin = endpoint(1, { last_auth_hint: "oauth", last_http_status: 401 });
  const open = endpoint(2, { last_auth_hint: "open" });
  const readable = endpoint(3, { tools_checked_at: checkedAt, list_hash: "abc" });
  for (const remotes of [[signin, open], [open, signin]]) {
    assert.deepEqual(flagsIn(pageFor(remotes)), ["Tool list not read on last check"]);
  }
  for (const remotes of [[signin, open, readable], [readable, signin, open], [signin, readable]]) {
    assert.deepEqual(flagsIn(pageFor(remotes)), ["Tool list read"]);
  }
  assert.deepEqual(
    flagsIn(pageFor([signin, endpoint(4, { last_auth_hint: "auth_required", last_http_status: 403 })])),
    ["Sign-in required, tools not read"],
  );
  // An endpoint that has never been checked does not change the result of checked ones.
  assert.deepEqual(
    flagsIn(pageFor([signin, endpoint(5, { state: "unknown", effective: "unknown", last_checked_at: null, last_auth_hint: null })])),
    ["Sign-in required, tools not read"],
  );
});

test("never-checked servers and servers without endpoints hide the tool list flag", () => {
  const never = endpoint(1, { state: "unknown", effective: "unknown", last_checked_at: null, first_checked_at: null, last_auth_hint: null });
  assert.equal(toolListFlag({ remotes: [never] }), null);
  assert.equal(toolListFlag({ remotes: [] }), null);
  assert.equal(toolListFlag(null), null);
  for (const remotes of [[], [never]]) {
    const html = pageFor(remotes, "unknown");
    assert.doesNotMatch(html, /tool-flag/);
    for (const flag of APPROVED_FLAGS) assert.ok(!html.includes(">" + flag + "<"));
  }
});

test("a missing tools_checked_at column renders without claiming a tool list was read", () => {
  const missing = endpoint(1);
  delete missing.tools_checked_at;
  assert.deepEqual(flagsIn(pageFor([missing])), ["Tool list not read on last check"]);
  const signin = { ...missing, last_auth_hint: "oauth", last_http_status: 401 };
  assert.deepEqual(flagsIn(pageFor([signin])), ["Sign-in required, tools not read"]);
});

test("every rendered tool list flag is one of the three approved strings", () => {
  const cases = [
    [endpoint(1, { tools_checked_at: checkedAt, list_hash: "abc" })],
    [endpoint(1, { tools_checked_at: new Date(at - 30 * 3600_000).toISOString(), list_hash: "abc" })],
    [endpoint(1, { last_auth_hint: "oauth", last_http_status: 401 })],
    [endpoint(1, { last_auth_hint: "auth_required", last_http_status: 403 })],
    [endpoint(1)],
    [endpoint(1, { state: "down", effective: "down", last_auth_hint: "timeout" })],
    [endpoint(1, { last_auth_hint: "oauth" }), endpoint(2)],
    [endpoint(1, { tools_checked_at: checkedAt }), endpoint(2, { last_auth_hint: "oauth" })],
  ];
  const seen = new Set();
  for (const remotes of cases) {
    const html = pageFor(remotes);
    const flags = flagsIn(html);
    assert.equal(flags.length, 1);
    assert.ok(APPROVED_FLAGS.includes(flags[0]), flags[0]);
    assert.doesNotMatch(html, />Tool list not read</);
    seen.add(flags[0]);
  }
  assert.deepEqual([...seen].sort(), [...APPROVED_FLAGS].sort());
});

test("server routes hide the flag before the first check and handle a missing tool column", { skip }, async () => {
  const d = createFakeD1(sqlite);
  for (const slug of ["com-example--never", "com-example--checked"]) {
    const name = "com.example/" + slug;
    d.raw.prepare("INSERT INTO servers (name, slug, title, description, publisher, official, vendor_keys, version, tier, opted_out, added_at) VALUES (?, ?, ?, 'An example MCP server.', 'example.com', 0, '', '1.0.0', 1, 0, ?)").run(name, slug, slug, ago(72));
    d.raw.prepare("INSERT INTO remotes (server_name, url, transport, host, next_check_at) VALUES (?, ?, 'streamable-http', ?, ?)").run(name, "https://" + slug + ".example.com/mcp", slug + ".example.com", checkedAt);
  }
  d.raw.prepare("UPDATE remotes SET state = 'up', last_auth_hint = 'open', last_http_status = 200, last_checked_at = ?, first_checked_at = ? WHERE server_name = ?").run(checkedAt, checkedAt, "com.example/com-example--checked");
  const get = async (path) => {
    const res = await handleStatusRequest(new Request("https://mcp.nodewright.com" + path), { STATUS_DB: d }, { waitUntil() {} }, { now: () => NOW, cache: null });
    assert.equal(res.status, 200, path);
    return res.text();
  };
  assert.doesNotMatch(await get("/status/com-example--never"), /tool-flag/);
  d.raw.exec("ALTER TABLE remotes DROP COLUMN tools_checked_at");
  assert.deepEqual(flagsIn(await get("/status/com-example--checked")), ["Tool list not read on last check"]);
  assert.doesNotMatch(await get("/status/com-example--never"), /tool-flag/);
});
