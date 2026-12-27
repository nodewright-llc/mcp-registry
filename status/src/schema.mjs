// Whether migrations 0002 / 0003 / 0004 are present. The status Worker must keep
// checking and keep serving feeds when a migration has not been applied yet.

function missingSchema(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table|no such column/i.test(msg);
}

export async function permanentTelemetryReady(db) {
  try {
    const row = await db
      .prepare(
        `SELECT
           (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'daily') AS daily_sql,
           (SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state_transitions') AS transitions_table`,
      )
      .first();
    const daily = typeof row?.daily_sql === "string" && /\bauth_fail\b/.test(row.daily_sql) && /\bp95_latency_ms\b/.test(row.daily_sql);
    return { rollup: daily, transitions: !!row?.transitions_table };
  } catch (err) {
    if (missingSchema(err)) return { rollup: false, transitions: false };
    throw err;
  }
}

export async function trustSignalsReady(db) {
  try {
    const row = await db
      .prepare(
        `SELECT
           (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'remotes') AS remotes_sql,
           (SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'security_events') AS events_table`,
      )
      .first();
    const sql = typeof row?.remotes_sql === "string" ? row.remotes_sql : "";
    return /\bsecurity_flags_json\b/.test(sql) && /\bsecurity_checked_at\b/.test(sql) && !!row?.events_table;
  } catch (err) {
    if (missingSchema(err)) return false;
    throw err;
  }
}

export async function toolWatchReady(db) {
  const empty = { watch: false, corrections: false };
  try {
    const row = await db
      .prepare(
        `SELECT
           (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'checks') AS checks_sql,
           (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'remotes') AS remotes_sql,
           (SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tool_changes') AS changes_table,
           (SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tool_snapshots') AS snapshots_table,
           (SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'corrections') AS corrections_table`,
      )
      .first();
    const checks = typeof row?.checks_sql === "string" && /\bspec_version\b/.test(row.checks_sql);
    const remotes = typeof row?.remotes_sql === "string" && /\btools_json\b/.test(row.remotes_sql);
    const tables = !!row?.changes_table && !!row?.snapshots_table;
    return { watch: checks && remotes && tables, corrections: !!row?.corrections_table };
  } catch {
    return empty;
  }
}
