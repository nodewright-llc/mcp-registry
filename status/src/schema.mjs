// Whether migration 0002 is present. The status Worker must keep checking and
// keep serving feeds when this migration has not been applied yet.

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
