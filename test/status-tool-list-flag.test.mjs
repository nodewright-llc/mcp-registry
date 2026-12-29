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
  assert.equal(toolListFlag({ remotes: [remote({ effective: "down", state: "down", last_auth_hint: "timeout" })] }), "Tool list not read");
  // Several endpoints: one readable list is enough.
  assert.equal(
    toolListFlag({ remotes: [remote({ last_auth_hint: "oauth" }), remote({ id: 2, tools_checked_at: ago(0.1), list_hash: "abc" })] }),
    "Tool list read",
  );
  // No endpoints at all.
  assert.equal(toolListFlag({ remotes: [] }), "Tool list not read");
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

test("routes load the stored tool-list time for the overview and server page", { skip }, async () => {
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
