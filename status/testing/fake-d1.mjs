// Test-only: a D1Database look-alike over an in-memory SQLite (node:sqlite,
// Node 22.13+). It implements the subset the status Worker uses: prepare(),
// bind(), all(), first(), run() and batch() (atomic), and counts queries so
// tests can assert the per-invocation D1 budget. Not shipped or deployed.

import { readFileSync, readdirSync } from "node:fs";

export async function loadSqlite() {
  try {
    const mod = await import("node:sqlite");
    return mod.DatabaseSync ? mod : null;
  } catch {
    return null;
  }
}

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);

export function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((f) => ({ name: f, sql: readFileSync(new URL(f, MIGRATIONS_DIR), "utf8") }));
}

export function createFakeD1(sqlite, { migrate = true } = {}) {
  const raw = new sqlite.DatabaseSync(":memory:");
  if (migrate) for (const { sql } of migrationFiles()) raw.exec(sql);
  const stats = { queries: 0, batches: 0, statementsInBatches: 0, maxParams: 0 };

  const plain = (row) => (row ? { ...row } : row);

  class Statement {
    constructor(sql, params = []) {
      this.sql = sql;
      this.params = params;
    }
    bind(...params) {
      for (const p of params) {
        if (p === undefined) throw new TypeError("D1_TYPE_ERROR: undefined cannot be bound");
      }
      if (params.length > 100) throw new Error("D1: too many bound parameters (max 100)");
      stats.maxParams = Math.max(stats.maxParams, params.length);
      return new Statement(this.sql, params);
    }
    _exec() {
      const stmt = raw.prepare(this.sql);
      if (stmt.columns && stmt.columns().length === 0) {
        const info = stmt.run(...this.params);
        return { results: [], success: true, meta: { changes: Number(info.changes) } };
      }
      const rows = stmt.all(...this.params).map(plain);
      return { results: rows, success: true, meta: { changes: 0 } };
    }
    async all() {
      stats.queries++;
      return this._exec();
    }
    async first(column) {
      stats.queries++;
      const row = this._exec().results[0] ?? null;
      return column ? row?.[column] ?? null : row;
    }
    async run() {
      stats.queries++;
      return this._exec();
    }
  }

  return {
    raw,
    stats,
    prepare(sql) {
      return new Statement(sql);
    },
    async batch(statements) {
      stats.batches++;
      stats.statementsInBatches += statements.length;
      stats.queries += statements.length;
      raw.exec("BEGIN");
      try {
        const out = statements.map((s) => s._exec());
        raw.exec("COMMIT");
        return out;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(sql) { // tracelamp:ignore tracelamp/shell-execution
      stats.queries++;
      raw.exec(sql);
      return { count: 1 };
    },
    resetStats() {
      Object.assign(stats, { queries: 0, batches: 0, statementsInBatches: 0, maxParams: 0 });
    },
  };
}
