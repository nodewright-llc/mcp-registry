import test from "node:test";
import assert from "node:assert/strict";
import { classifyNologin } from "../status/src/nologin-classify.mjs";
import { planNologinWrite } from "../status/src/nologin-store.mjs";
import { runDaily } from "../status/src/daily.mjs";
import { runProbeCycle } from "../status/src/scheduler.mjs";
import { watchRemotes } from "../status/src/tool-watch.mjs";
import { createFakeD1, loadSqlite, migrationFiles } from "../status/testing/fake-d1.mjs";
import { handleStatusRequest } from "../status/src/routes.mjs";
import { handleMcpHttp } from "../remote/http.mjs";

const sqlite = await loadSqlite();
const skip = !sqlite;
const start = Date.parse("2026-12-30T00:00:00Z");
const time = hour => start + hour * 3600000;
const iso = hour => new Date(time(hour)).toISOString();
const listed = (...tools) => classifyNologin({
  kind: "listed", stage: "tools_list", httpStatus: 200, tools, listHash: "abc",
}, { serverName: "docs" });

test("only explicit annotations and whole verbs in allowed positions count", () => {
  assert.equal(listed().label, "answers_without_signin_empty");
  for (const name of ["getDocs", "get_delete_history", "list.delete", "postage", "docs", "a_b_write"]) {
    assert.equal(listed({ name }).label, "answers_without_signin", name);
  }
  for (const name of ["app_delete_user", "delete_user", "aws_s3_bucket_destroy", "app.delete_user", "execTask", "app:revoke"]) {
    assert.equal(listed({ name }).label, "answers_priority_tools", name);
  }
  for (const name of ["create_canvas", "app/sendEmail", "app-patch"]) {
    assert.equal(listed({ name }).label, "answers_write_tools");
  }
  for (const annotations of [{ readOnlyHint: false }, { destructiveHint: true }]) {
    assert.equal(listed({ name: "docs", annotations }).reasons[0].rule, "annotation");
  }
  const annotations = { readOnlyHint: true, destructiveHint: true };
  assert.equal(listed({ name: "docs", annotations }).writeToolCount, 0);
  assert.deepEqual(listed({ name: "deleteUser", annotations }).reasons, [{ name: "deleteUser", rule: "conflict" }]);
  const mixed = listed(...["delete", "send", "add", "update"].map(name => ({ name })));
  assert.equal(mixed.reasons.length, 3);
  assert.equal(mixed.priorityToolCount, 1);
  assert.equal(mixed.writeToolCount, 3);
  assert.equal(classifyNologin({ kind: "unknown" }), null);
  assert.equal(classifyNologin({ kind: "listed", tools: [], complete: false }), null);
  for (const stage of ["handshake", "tools_list"]) {
    const row = classifyNologin({ kind: "signin", stage, httpStatus: 401 });
    assert.equal(row.label, "signin_required");
    assert.equal(row.stage, stage);
  }
  assert.equal(classifyNologin({ kind: "forbidden", httpStatus: 403 }).label, "signin_or_blocked");
});

test("changes to evidence reset confirmation", () => {
  const observation = listed({ name: "read" });
  const first = planNologinWrite(null, observation, iso(0), 1);
  const confirmed = planNologinWrite(first, observation, iso(20), 1);
  assert.equal(planNologinWrite(confirmed, null, iso(21), 1), null);
  const changed = planNologinWrite(confirmed, { ...observation, listHash: "def" }, iso(22), 1);
  assert.equal(changed.first_seen_at, iso(22));
  assert.equal(changed.confirmed_at, null);
  for (const delta of [{ stage: "handshake" }, { httpStatus: 201 }]) {
    const updated = planNologinWrite(confirmed, { ...observation, ...delta }, iso(22), 1);
    assert.equal(updated.first_seen_at, iso(22));
    assert.equal(updated.confirmed_at, null);
    assert.equal(updated.stage, delta.stage ?? observation.stage);
    assert.equal(updated.http_status, delta.httpStatus ?? 200);
  }
  const upgraded = planNologinWrite(confirmed, observation, iso(23), 2);
  assert.equal(upgraded.first_seen_at, iso(23));
  assert.equal(upgraded.confirmed_at, null);
  assert.equal(upgraded.classifier_version, 2);
});

const url = "https://docs.example.com/mcp";
function database(migrate = true) {
  const db = createFakeD1(sqlite, { migrate });
  if (!migrate) for (const file of migrationFiles()) if (!file.name.startsWith("0008")) db.raw.exec(file.sql);
  db.raw.prepare("INSERT INTO servers(name,slug,tier,added_at,vendor_keys) VALUES ('docs','docs',1,?,',stripe,')").run(iso(-72));
  db.raw.prepare("INSERT INTO remotes(server_name,url,transport,host,next_check_at) VALUES ('docs',?,'streamable-http','docs.example.com',?)").run(url, iso(-1));
  return db;
}

const row = db => db.raw.prepare("SELECT * FROM nologin_private").get();
async function cycle(db, hour, { status = 200, handshake = false, name = "read", nologinCollect, partial = false, legacy = false, pageTwo, tools = [{ name }] } = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (target, init) => {
    const rpc = init.body && JSON.parse(init.body);
    calls.push([String(target), init.method, rpc?.method, init.body]);
    if (!rpc) return new Response(null, { status: status === 401 ? 401 : 404 });
    if (legacy && rpc.method === "server/discover") return new Response(null, { status: 404 });
    if (pageTwo && rpc.params?.cursor) return new Response(null, { status: pageTwo });
    const list = rpc.method === "tools/list";
    if ((list || handshake) && status !== 200) return new Response(null, { status });
    const result = list ? { tools, nextCursor: partial || pageTwo ? "more" : undefined } : { protocolVersion: "2025-06-18", capabilities: { tools: {} } };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  try {
    db.raw.prepare("UPDATE remotes SET next_check_at=?").run(iso(hour));
    const summary = await runProbeCycle(db, { now: () => time(hour), probe: watchRemotes, nologinCollect });
    assert.doesNotMatch(JSON.stringify(summary), /nologin/);
    assert.doesNotMatch(JSON.stringify(calls), /tools\/call/);
    return calls.map(call => call.slice(0, 3));
  } finally {
    globalThis.fetch = original;
  }
}

test("only conclusive changes and the first confirmation write a row", { skip }, async () => {
  const db = database();
  await cycle(db, 0, { status: 401, handshake: true });
  assert.equal(row(db).stage, "handshake");
  assert.equal(row(db).label, "signin_required");
  db.raw.exec("UPDATE nologin_private SET override_code='review'");
  await cycle(db, 1);
  const open = row(db);
  assert.equal(open.label, "answers_without_signin");
  assert.equal(open.prev_signin, 1);
  await cycle(db, 20);
  assert.deepEqual(row(db), open);
  await cycle(db, 21);
  const confirmed = row(db);
  assert.equal(confirmed.confirmed_at, iso(21));
  await cycle(db, 22);
  await cycle(db, 23, { partial: true });
  assert.deepEqual(row(db), confirmed);
  await cycle(db, 24, { name: "deleteUser" });
  assert.equal(row(db).confirmed_at, null);
  assert.equal(row(db).first_seen_at, iso(24));
  assert.equal(row(db).prev_signin, 1);
  await cycle(db, 25, { status: 401 });
  assert.equal(row(db).stage, "tools_list");
  assert.equal(row(db).prev_signin, 0);
  assert.equal(row(db).override_code, "review");
});

test("flag and expiry leave requests identical and storage empty", { skip }, async () => {
  const calls = await cycle(database(), 0);
  assert.deepEqual(calls, [[url, "POST", "server/discover"], [url, "POST", "tools/list"]]);
  for (const [hour, nologinCollect] of [[0, false], [400, true]]) {
    const db = database();
    assert.deepEqual(await cycle(db, hour, { nologinCollect }), calls);
    assert.equal(row(db), undefined);
  }
});

test("missing migration skips once and preserves status", { skip }, async t => {
  const db = database(false);
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  await cycle(db, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [["mcp-status: nologin private table missing; skipping nologin collection"]]);
  assert.equal(error.mock.callCount(), 0);
});

const optOuts = [
  "INSERT INTO optouts(host,added_at) VALUES ('example.com','today')",
  "INSERT INTO optouts(host,added_at) VALUES ('docs.example.com','today')",
  "UPDATE servers SET opted_out=1",
];

async function daily(db, hour) {
  const result = await runDaily(db, { now: () => time(hour), fetchPage: async () => ({ servers: [], metadata: {} }) });
  assert.equal(result.syncError, null);
}

test("daily purges host and server opt-outs with collection off or expired", { skip }, async () => {
  for (const [hour, nologinCollect] of [[1, false], [400, true]]) {
    for (const sql of optOuts) {
      const db = database();
      await cycle(db, 0);
      db.raw.exec(sql);
      await cycle(db, hour, { nologinCollect });
      assert.ok(row(db));
      await daily(db, hour);
      assert.equal(row(db), undefined);
    }
  }
});

test("upsert respects opt-outs arriving just before the batch", { skip }, async t => {
  const errors = t.mock.method(console, "error", () => {});
  for (const sql of optOuts) {
    const db = database();
    const batch = db.batch.bind(db);
    let attempted = false;
    db.batch = statements => {
      if (statements.some(stmt => /INSERT INTO nologin_private/i.test(stmt.sql))) {
        attempted = true;
        db.raw.exec(sql);
      }
      return batch(statements);
    };
    await cycle(db, 0);
    assert.ok(attempted);
    assert.equal(row(db), undefined);
  }
  assert.equal(errors.mock.callCount(), 0);
});

test("daily silently skips missing private table", { skip }, async t => {
  const errors = t.mock.method(console, "error", () => {});
  const logs = t.mock.method(console, "log", () => {});
  await daily(database(false), 400);
  assert.equal(errors.mock.callCount() + logs.mock.callCount(), 0);
});

test("soft batch and cleanup failures are logged without stopping jobs", { skip }, async t => {
  const db = database();
  const errors = t.mock.method(console, "error", () => {});
  const batch = db.batch.bind(db);
  db.batch = statements => statements.some(stmt => /INSERT INTO nologin_private/i.test(stmt.sql))
    ? Promise.resolve([{ success: false }]) : batch(statements);
  await cycle(db, 0);
  assert.match(errors.mock.calls[0].arguments[0], /nologin write failed/);
  const prepare = db.prepare.bind(db);
  db.prepare = sql => /DELETE FROM nologin_private/i.test(sql)
    ? { run: async () => ({ success: false }) } : prepare(sql);
  await daily(db, 400);
  assert.match(errors.mock.calls[1].arguments[0], /nologin cleanup failed/);
});

async function publicBodies(db) {
  const paths = ["", "/docs", "/about", "/map", "/api/map.json", "/api/summary.json", "/api/provenance.json?server=docs",
    "/api/docs.json", "/vendor/stripe", "/corrections", "/pricing", "/feeds/changes.json", "/feeds/changes.atom",
    "/feeds/changes.rss", "/feeds/servers/docs.json", "/feeds/public-key.txt", "/badge/docs.svg", "/sitemap.xml",
    "/webmcp.js", "/lock.js"].map(path => "/status" + path);
  const bodies = {};
  for (const path of [...paths, "/sitemap.xml", "/sitemap-status.xml", "/robots.txt", "/llms.txt", "/mcp"]) {
    const request = new Request("https://mcp.nodewright.com" + path, path === "/mcp" ? {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    } : {});
    const response = path === "/mcp" || path === "/llms.txt" ? await handleMcpHttp(request)
      : await handleStatusRequest(request, { STATUS_DB: db }, null, { now: () => start, cache: null, registryLookup: async () => null });
    const body = await response.text();
    if (["/status", "/status/docs", "/status/about", "/status/api/summary.json", "/llms.txt", "/mcp"].includes(path)) {
      assert.equal(response.status, 200, path);
    }
    // Every listed public route must really render, so a 404 cannot pass the comparison.
    assert.ok([200, 301].includes(response.status), path + " -> " + response.status);
    if (path === "/mcp") assert.ok(JSON.parse(body).result.tools.length);
    assert.doesNotMatch(body, /nologin|answers_without_signin|answers_priority_tools|answers_write_tools|signin_or_blocked|private_marker_server|known_issues_private|quartz_issue_zz/i, path);
    bodies[path] = [response.status, body];
  }
  return bodies;
}

const issueInsert = `INSERT INTO known_issues_private(id,title,kind,entry_json,checked_at,updated_at)
  VALUES ('synthetic','quartz_issue_zz','example','{}','a','b')`;

test("known_issues_private starts empty and enforces private unreviewed entries", { skip }, () => {
  const { raw } = database();
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM known_issues_private").get().n, 0);
  raw.exec(issueInsert);
  assert.throws(() => raw.exec("UPDATE known_issues_private SET review_status='reviewed'"), /CHECK constraint failed/);
  assert.throws(() => raw.exec("UPDATE known_issues_private SET visibility='public'"), /CHECK constraint failed/);
});

test("public responses remain byte-identical with nologin_private and known_issues_private rows", { skip }, async () => {
  const db = database();
  await cycle(db, 0, { nologinCollect: false });
  const before = await publicBodies(db);
  const trial = database();
  trial.raw.exec(issueInsert);
  trial.raw.exec(`INSERT INTO nologin_private(remote_id,server_name,label,reasons_json,first_seen_at,last_seen_at,classifier_version)
    VALUES (99,'private_marker_server','answers_priority_tools','[{"name":"nologin_marker_tool_zz","rule":"name_priority"}]','a','b',1)`);
  await cycle(trial, 0);
  assert.equal(trial.raw.prepare("SELECT COUNT(*) n FROM nologin_private").get().n, 2);
  assert.deepEqual(await publicBodies(trial), before);
});

test("private batch failure leaves the status check committed", { skip }, async t => {
  const db = database();
  db.raw.exec(`CREATE TRIGGER reject_trial BEFORE INSERT ON nologin_private
    BEGIN SELECT RAISE(ABORT, 'trial unavailable'); END`);
  const error = t.mock.method(console, "error", () => {});
  await cycle(db, 0);
  assert.equal(row(db), undefined);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM checks").get().n, 1);
  assert.match(error.mock.calls[0].arguments[0], /^mcp-status: nologin write failed: /);
});

test("legacy and SSE requests are independent of collection", { skip }, async () => {
  for (const options of [{ legacy: true, handshake: true, status: 401 }, { legacy: true }, { status: 401 }]) {
    const db = database();
    const off = database();
    if (!options.legacy) {
      for (const d of [db, off]) d.raw.exec("UPDATE remotes SET transport='sse'");
    }
    const calls = await cycle(db, 0, options);
    assert.deepEqual(await cycle(off, 0, { ...options, nologinCollect: false }), calls);
    assert.equal(row(off), undefined);
    if (!options.legacy) {
      assert.deepEqual(calls, [[url, "GET", undefined]]);
      assert.equal(row(db), undefined);
    } else {
      assert.equal(calls[1][2], "initialize");
      assert.equal(row(db).stage, options.handshake ? "handshake" : "tools_list");
      assert.equal(row(db).label, options.handshake ? "signin_required" : "answers_without_signin");
    }
  }
});

test("later challenges and malformed entries leave prior evidence unchanged", { skip }, async () => {
  const db = database();
  await cycle(db, 0, { status: 401, handshake: true });
  await cycle(db, 1, { status: 401 });
  const prior = row(db);
  assert.equal(prior.stage, "tools_list");
  assert.equal(prior.first_seen_at, iso(1));
  let hour = 22;
  for (const pageTwo of [401, 403]) {
    const calls = await cycle(db, hour++, { pageTwo });
    assert.equal(calls.filter(call => call[2] === "tools/list").length, 2);
    assert.deepEqual(row(db), prior);
  }
  for (const entry of [null, "bad", {}, { name: 1 }, { name: " " }]) {
    await cycle(db, hour++, { tools: [{ name: "read" }, entry] });
    assert.deepEqual(row(db), prior);
  }
});

test("private writes stop between initial insert and confirmation and after confirmation", { skip }, async () => {
  const db = database();
  db.raw.exec(`
    CREATE TABLE writes (inserts INTEGER, updates INTEGER);
    INSERT INTO writes VALUES (0, 0);
    CREATE TRIGGER count_insert AFTER INSERT ON nologin_private
      BEGIN UPDATE writes SET inserts = inserts + 1; END;
    CREATE TRIGGER count_update AFTER UPDATE ON nologin_private
      BEGIN UPDATE writes SET updates = updates + 1; END;
  `);
  for (const hour of [0, 1, 19, 20, 21, 41]) {
    await cycle(db, hour);
    const counts = db.raw.prepare("SELECT * FROM writes").get();
    assert.equal(counts.inserts, 1);
    assert.equal(counts.updates, hour < 20 ? 0 : 1);
  }
  assert.equal(row(db).confirmed_at, iso(20));
});

test("403 preserves prior sign-in evidence through a successful listing", { skip }, async () => {
  const db = database();
  await cycle(db, 0, { status: 401 });
  await cycle(db, 1, { status: 403 });
  assert.equal(row(db).label, "signin_or_blocked");
  assert.equal(row(db).prev_signin, 1);
  await cycle(db, 2);
  assert.equal(row(db).label, "answers_without_signin");
  assert.equal(row(db).prev_signin, 1);
});

test("uptime-only probes ignore handshake challenges for private evidence", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  const { results } = await watchRemotes([{ url, transport: "streamable-http", watchTools: false }]);
  assert.equal(results[0].nologin, null);
});

test("private validation leaves the first parsed snapshot intact", async t => {
  const result = { tools: [{ name: "read" }] };
  const match = { id: "tools-1", result };
  const mismatch = { id: "tools-2", result };
  let reply;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    if (JSON.parse(init.body).method === "tools/list") return reply;
    return Response.json({ result: { capabilities: { tools: {} } } });
  });
  for (const body of [
    { result },
    { result: { ...result, nextCursor: 7 } },
    mismatch,
    { jsonrpc: "1.0", result },
    { result: { tools: [...result.tools, { name: "\u0000\u001f\u007f " }] } },
    `data: ${JSON.stringify(mismatch)}\n\ndata: ${JSON.stringify(match)}\n\n`,
  ]) {
    reply = typeof body === "string"
      ? new Response(body, { headers: { "Content-Type": "text/event-stream" } })
      : Response.json(body);
    const { results: [probe] } = await watchRemotes([{ url, transport: "streamable-http" }]);
    assert.equal(probe.toolSnapshot.toolCount, 1);
    if (body.result === result && !body.id && !body.jsonrpc) assert.ok(probe.nologin);
    else assert.equal(probe.nologin, null);
  }
});

test("probes skip private cleanup and its optout scan", { skip }, async t => {
  const db = database();
  const queries = t.mock.method(db, "prepare");
  await cycle(db, 0);
  await cycle(db, 1, { nologinCollect: false });
  await cycle(db, 400);
  for (const { arguments: [sql] } of queries.mock.calls) {
    if (/INSERT INTO nologin_private/i.test(sql)) continue;
    assert.ok(!/DELETE FROM nologin_private|nologin_private[^]*FROM optouts/i.test(sql), "unexpected private cleanup");
  }
});

test("failed private read preserves confirmed evidence", { skip }, async t => {
  const db = database();
  await cycle(db, 0);
  await cycle(db, 20);
  const saved = row(db);
  assert.ok(saved.confirmed_at);
  const prepare = db.prepare.bind(db);
  const errors = t.mock.method(console, "error", () => {});
  let response;
  t.mock.method(db, "prepare", sql => /SELECT \* FROM nologin_private/i.test(sql)
    ? { bind: () => ({ all: async () => response }) } : prepare(sql));
  for (response of [{ success: false, results: [] }, { success: false }, {}, undefined]) {
    await cycle(db, 21 + errors.mock.callCount());
    assert.deepEqual(row(db), saved);
  }
  assert.equal(errors.mock.callCount(), 4);
});
