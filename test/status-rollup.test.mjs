import assert from "node:assert/strict";
import test from "node:test";
import { ROLLUP_SQL, ROLLUP_SQL_LEGACY, maintenanceStatements } from "../status/src/daily.mjs";
import { createFakeD1, loadSqlite, migrationFiles } from "../status/testing/fake-d1.mjs";

const sqlite = await loadSqlite();
const skip = sqlite ? false : "node:sqlite is not available in this Node version";
const DAY = 24 * 3600_000;
const HOUR = 3600_000;
const START = Date.parse("2026-12-10T00:00:00Z");
const SERVERS = 4000;
const iso = (ms) => new Date(ms).toISOString();

// Frozen reference queries from before the grouped rollup rewrite.
const OLD = {
  current: "WITH c AS (\n  SELECT remote_id, ok, latency_ms, auth_hint, http_status FROM checks WHERE checked_at >= ?1 AND checked_at < ?2\n), lat AS (\n  SELECT remote_id, latency_ms,\n         ROW_NUMBER() OVER (PARTITION BY remote_id ORDER BY latency_ms) AS rn,\n         COUNT(*) OVER (PARTITION BY remote_id) AS cnt\n  FROM c WHERE ok = 1 AND latency_ms IS NOT NULL\n), p50 AS (\n  SELECT remote_id, latency_ms FROM lat WHERE rn = (cnt + 1) / 2\n), p95 AS (\n  SELECT remote_id, latency_ms FROM lat WHERE rn = CASE WHEN cnt <= 1 THEN 1 ELSE (cnt * 95 + 99) / 100 END\n)\nINSERT OR REPLACE INTO daily (remote_id, day, checks, ok, p50_latency_ms, auth_fail, timeout, http_5xx, other_fail, p95_latency_ms)\nSELECT c.remote_id, ?3, COUNT(*), SUM(c.ok),\n       (SELECT p50.latency_ms FROM p50 WHERE p50.remote_id = c.remote_id),\n       SUM(CASE WHEN c.ok = 0 AND c.auth_hint <> 'timeout' AND (c.http_status IS NULL OR c.http_status < 500)\n                 AND (c.auth_hint = 'oauth_broken' OR c.http_status IN (401, 403)) THEN 1 ELSE 0 END),\n       SUM(CASE WHEN c.ok = 0 AND c.auth_hint = 'timeout' THEN 1 ELSE 0 END),\n       SUM(CASE WHEN c.ok = 0 AND c.auth_hint <> 'timeout' AND c.http_status >= 500 THEN 1 ELSE 0 END),\n       SUM(CASE WHEN c.ok = 0 AND c.auth_hint <> 'timeout' AND (c.http_status IS NULL OR c.http_status < 500)\n                 AND c.auth_hint <> 'oauth_broken' AND (c.http_status IS NULL OR c.http_status NOT IN (401, 403)) THEN 1 ELSE 0 END),\n       (SELECT p95.latency_ms FROM p95 WHERE p95.remote_id = c.remote_id)\nFROM c GROUP BY c.remote_id",
  legacy: "WITH c AS (\n  SELECT remote_id, ok, latency_ms FROM checks WHERE checked_at >= ?1 AND checked_at < ?2\n), lat AS (\n  SELECT remote_id, latency_ms,\n         ROW_NUMBER() OVER (PARTITION BY remote_id ORDER BY latency_ms) AS rn,\n         COUNT(*) OVER (PARTITION BY remote_id) AS cnt\n  FROM c WHERE ok = 1 AND latency_ms IS NOT NULL\n), p50 AS (\n  SELECT remote_id, latency_ms FROM lat WHERE rn = (cnt + 1) / 2\n)\nINSERT OR REPLACE INTO daily (remote_id, day, checks, ok, p50_latency_ms)\nSELECT c.remote_id, ?3, COUNT(*), SUM(c.ok), (SELECT p50.latency_ms FROM p50 WHERE p50.remote_id = c.remote_id)\nFROM c GROUP BY c.remote_id",
};

function open(t, legacy = false) {
  const d = createFakeD1(sqlite, { migrate: false });
  const migrations = migrationFiles();
  for (const m of legacy ? migrations.slice(0, 2) : migrations) d.raw.exec(m.sql);
  t.after(() => d.raw.close());
  return d;
}

function seed(raw) {
  let state = 0x5eed1234;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const server = raw.prepare("INSERT INTO servers (name, slug, tier, added_at) VALUES (?, ?, ?, ?)");
  const remote = raw.prepare("INSERT INTO remotes (id, server_name, url, transport, host, state, next_check_at) VALUES (?, ?, ?, 'streamable-http', ?, ?, ?)");
  const check = raw.prepare("INSERT INTO checks (remote_id, checked_at, auth_hint, http_status, latency_ms, ok) VALUES (?, ?, ?, ?, ?, ?)");
  raw.exec("BEGIN");
  for (let id = 1; id <= SERVERS; id++) {
    const kind = id % 10;
    const midday = id % 13 === 0;
    const added = midday ? START + DAY + 12 * HOUR : START - DAY;
    const host = id % 3 === 0 ? "dedicated-" + id + ".example.com" : "shared-" + (id % 20) + ".example.com";
    const remoteState = ["up", "up", "up", "down", "up", "down", "up", "blocked", "down", "unknown"][kind];
    const name = "io.github.lantern/server-" + id;
    server.run(name, "lantern-" + id, (id % 3) + 1, iso(added));
    remote.run(id, name, "https://" + host + "/mcp/" + id, host, remoteState, iso(START + 2 * DAY));

    for (let day = 0; day < 2; day++) {
      const begin = START + day * DAY;
      if (kind === 9) continue; // No probes on either day.
      let count = 2 + Math.floor(random() * 5);
      if (id % 101 === 0) count = 1;
      if (id % 211 === 0) count = 21;
      const from = midday ? Math.max(begin, added) : begin;
      if (from >= begin + DAY) continue;
      for (let j = 0; j < count; j++) {
        const time = j === 0 ? from : from + Math.floor(((begin + DAY - 1 - from) * j) / (count - 1));
        const draw = random();
        let result;
        if (kind <= 2 || (kind === 7 && draw < 0.5)) {
          result = draw < 0.08
            ? ["open", 500, 9000, 0]
            : ["open", 200, draw < 0.12 ? null : Math.floor(random() * 20) * 25, 1];
        } else if (kind === 3) {
          result = draw < 0.5 ? ["http_error", 503, 4000, 0] : ["http_error", 500, null, 0];
        } else if (kind === 4) {
          result = draw < 0.3 ? ["auth_required", 401, Math.floor(random() * 300), 1]
            : draw < 0.6 ? ["auth_required", 401, null, 0]
            : draw < 0.8 ? ["oauth", 403, null, 0]
            : ["oauth_broken", null, null, 0];
        } else if (kind === 5) {
          result = draw < 0.5 ? ["timeout", null, 4000, 0] : ["unreachable", null, null, 0];
        } else if (kind === 6) {
          result = ["open", 200, 100, 1]; // Tied latencies.
        } else if (kind === 7) {
          result = ["blocked", 404, null, 0];
        } else {
          result = draw < 0.3 ? ["timeout", 503, null, 0]
            : draw < 0.6 ? ["open", 200, null, 1]
            : ["open", 200, 0, 1];
        }
        check.run(id, iso(time), ...result);
      }
    }
    if (id % 17 === 0) {
      // Outside both requested days: previous day and the exclusive end.
      check.run(id, iso(START - 1), "open", 200, 9999, 1);
      check.run(id, iso(START + 2 * DAY), "open", 200, 8888, 1);
    }
  }
  raw.prepare("INSERT INTO daily (remote_id, day, checks, ok, p50_latency_ms) VALUES (9, '2026-12-09', 3, 2, 75)").run();
  // Recomputing a day replaces an earlier rollup for the same remote and day.
  raw.prepare("INSERT INTO daily (remote_id, day, checks, ok, p50_latency_ms) VALUES (1, '2026-12-10', 99, 99, 99)").run();
  raw.exec("COMMIT");
}

const plain = (rows) => rows.map((r) => ({ ...r }));
const rowsOf = (d) => plain(d.raw.prepare("SELECT * FROM daily ORDER BY day, remote_id").all());

for (const legacy of [false, true]) {
  test((legacy ? "legacy" : "current") + " rollup matches the previous query for 4,000 seeded servers", { skip }, (t) => {
    const before = open(t, legacy);
    const after = open(t, legacy);
    seed(before.raw);
    seed(after.raw);

    const coverage = after.raw.prepare(
      "SELECT COUNT(*) AS probes, COUNT(DISTINCT remote_id) AS probed FROM checks WHERE checked_at >= ? AND checked_at < ?"
    ).get(iso(START), iso(START + 2 * DAY));
    assert.equal(after.raw.prepare("SELECT COUNT(*) n FROM servers").get().n, SERVERS);
    assert.ok(coverage.probes > SERVERS * 4);
    assert.equal(coverage.probed, SERVERS - SERVERS / 10);
    assert.ok(after.raw.prepare("SELECT COUNT(*) n FROM remotes WHERE host = 'shared-1.example.com'").get().n > 100);
    assert.ok(after.raw.prepare("SELECT COUNT(*) n FROM servers WHERE added_at = ?").get(iso(START + DAY + 12 * HOUR)).n > 300);

    let oldMs = 0;
    let newMs = 0;
    for (let day = 0; day < 2; day++) {
      const begin = START + day * DAY;
      const args = [iso(begin), iso(begin + DAY), iso(begin).slice(0, 10)];
      // Materializing this CTE only avoids repeating the same latency work;
      // the legacy reference remains the original correlated query.
      const oldQuery = legacy ? OLD.legacy.replace("), lat AS (", "), lat AS MATERIALIZED (") : OLD.current;
      const newQuery = legacy ? ROLLUP_SQL_LEGACY : ROLLUP_SQL;
      let time = performance.now();
      before.raw.prepare(oldQuery).run(...args);
      oldMs += performance.now() - time;
      time = performance.now();
      after.raw.prepare(newQuery).run(...args);
      newMs += performance.now() - time;
      const expected = rowsOf(before);
      assert.deepEqual(rowsOf(after), expected);

      // Nightly runs recompute completed days; a repeat must be identical.
      after.raw.prepare(newQuery).run(...args);
      assert.deepEqual(rowsOf(after), expected);
    }

    const daily = after.raw;
    assert.equal(daily.prepare("SELECT COUNT(*) n FROM daily WHERE remote_id = 9 AND day <> '2026-12-09'").get().n, 0);
    assert.equal(daily.prepare("SELECT COUNT(*) n FROM daily WHERE remote_id = 13 AND day = '2026-12-10'").get().n, 0);
    assert.equal(daily.prepare("SELECT COUNT(*) n FROM daily WHERE remote_id = 13 AND day = '2026-12-11'").get().n, 1);
    assert.equal(daily.prepare("SELECT p50_latency_ms FROM daily WHERE remote_id = 5 AND day = '2026-12-10'").get().p50_latency_ms, null);
    if (!legacy) {
      const sums = daily.prepare("SELECT SUM(auth_fail) auth, SUM(timeout) timeout, SUM(http_5xx) server, SUM(other_fail) other, SUM(ok) ok FROM daily").get();
      for (const [key, value] of Object.entries(sums)) assert.ok(value > 0, key);
    }
    t.diagnostic(SERVERS + " servers, " + coverage.probes + " probes across two days; previous=" + oldMs.toFixed(1) + " ms, current=" + newMs.toFixed(1) + " ms for first runs");
  });
}

test("nightly rollups use grouped joins without per-server correlated subqueries", { skip }, (t) => {
  for (const legacy of [false, true]) {
    const d = open(t, legacy);
    const sql = legacy ? ROLLUP_SQL_LEGACY : ROLLUP_SQL;
    const prepared = [];
    maintenanceStatements({
      prepare(query) {
        prepared.push(query);
        return { bind() { return this; } };
      },
    }, START + 2 * DAY, {
      toolWatch: false, telemetry: !legacy, trustSignals: false, pruneChecks: false,
    });
    assert.deepEqual(prepared.slice(0, 2), [sql, sql]);

    const finalSelect = sql.slice(sql.indexOf("INSERT OR REPLACE INTO daily"));
    assert.equal((sql.match(/\bSELECT\b/gi) ?? []).length, legacy ? 5 : 6, "only the expected CTE queries and final select");
    assert.equal((finalSelect.match(/\bSELECT\b/gi) ?? []).length, 1, "no per-server subqueries in the final select");
    assert.match(finalSelect, /LEFT JOIN p50 ON p50\.remote_id = totals\.remote_id/);
    if (!legacy) assert.match(finalSelect, /LEFT JOIN p95 ON p95\.remote_id = totals\.remote_id/);

    const explain = (query) => d.raw.prepare("EXPLAIN QUERY PLAN " + query)
      .all(iso(START), iso(START + DAY), "2026-12-10").map((r) => r.detail).join("\n");
    assert.match(explain(legacy ? OLD.legacy : OLD.current), /CORRELATED/);
    const plan = explain(sql);
    assert.doesNotMatch(plan, /CORRELATED/);
    assert.match(plan, /SEARCH .*USING AUTOMATIC .*INDEX.*LEFT-JOIN/);
  }
});
