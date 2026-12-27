// Cold archive of completed UTC days of raw `checks` to R2 as gzipped NDJSON.
// Zero npm dependencies: CompressionStream('gzip') is a Web Standard.
// Key: checks/YYYY/MM/YYYY-MM-DD.ndjson.gz
//
// If ARCHIVE_BUCKET is not bound (local/tests), this skips the upload and
// returns { bound: false }. Callers then prune by age as usual.
// If the bucket is bound, a day is listed in `archived` only after a verified
// object exists (head size and row_count match D1, or put() returned a result).
// Failed days stay in D1. Already-archived days do not count toward the
// ARCHIVE_MAX_DAYS_PER_RUN upload cap.

const DAY_MS = 24 * 3600_000;
export const ARCHIVE_PAGE_SIZE = 1500;
export const ARCHIVE_MAX_DAYS_PER_RUN = 7;

export function archiveKey(day) {
  const [year, month] = String(day).split("-");
  return `checks/${year}/${month}/${day}.ndjson.gz`;
}

function ndjsonLine(row) {
  return JSON.stringify({
    remote_id: row.remote_id,
    checked_at: row.checked_at,
    auth_hint: row.auth_hint,
    http_status: row.http_status ?? null,
    latency_ms: row.latency_ms ?? null,
    ok: row.ok,
    spec_version: row.spec_version ?? null,
    tool_count: row.tool_count ?? null,
    list_hash: row.list_hash ?? null,
  });
}

function dayBounds(day) {
  const start = `${day}T00:00:00.000Z`;
  return { start, end: new Date(Date.parse(start) + DAY_MS).toISOString() };
}

async function countDay(db, start, end) {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM checks WHERE checked_at >= ?1 AND checked_at < ?2")
    .bind(start, end)
    .first();
  return Number(row?.n) || 0;
}

export function archiveHeadMatches(headRes, rowCount) {
  return !!headRes && Number(headRes.size) > 0 && Number(headRes.customMetadata?.row_count) === rowCount;
}

async function readPage(db, start, end, cursorAt, cursorId) {
  if (cursorAt) {
    const { results = [] } = await db
      .prepare(
        `SELECT remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash
         FROM checks
         WHERE checked_at >= ?1 AND checked_at < ?2
           AND (checked_at, remote_id) > (?3, ?4)
         ORDER BY checked_at, remote_id
         LIMIT ?5`,
      )
      .bind(start, end, cursorAt, cursorId, ARCHIVE_PAGE_SIZE)
      .all();
    return results;
  }
  const { results = [] } = await db
    .prepare(
      `SELECT remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash
       FROM checks
       WHERE checked_at >= ?1 AND checked_at < ?2
       ORDER BY checked_at, remote_id
       LIMIT ?3`,
    )
    .bind(start, end, ARCHIVE_PAGE_SIZE)
    .all();
  return results;
}

// Paginate NDJSON into gzip and collect a known-length Uint8Array. workerd
// rejects a CompressionStream body on R2 put() because it has no known length.
async function gzipDay(db, start, end) {
  const gzip = new CompressionStream("gzip");
  const writer = gzip.writable.getWriter();
  const reader = gzip.readable.getReader();
  const chunks = [];
  let total = 0;
  const drain = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  })();
  const encoder = new TextEncoder();
  let cursorAt = null;
  let cursorId = null;
  while (true) {
    const results = await readPage(db, start, end, cursorAt, cursorId);
    if (!results.length) break;
    const last = results[results.length - 1];
    cursorAt = last.checked_at;
    cursorId = last.remote_id;
    await writer.write(encoder.encode(`${results.map(ndjsonLine).join("\n")}\n`));
    if (results.length < ARCHIVE_PAGE_SIZE) break;
  }
  await writer.close();
  await drain;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function inspectDay(db, bucket, day) {
  const key = archiveKey(day);
  const { start, end } = dayBounds(day);
  const rowCount = await countDay(db, start, end);
  if (rowCount <= 0) return { key, rowCount, start, end, archived: true, uploaded: false };
  if (typeof bucket.head === "function") {
    const existing = await bucket.head(key);
    if (archiveHeadMatches(existing, rowCount)) {
      return { key, rowCount, start, end, archived: true, uploaded: false };
    }
  }
  return { key, rowCount, start, end, archived: false, uploaded: false };
}

async function uploadDay(db, bucket, day, info) {
  const gzipBytes = await gzipDay(db, info.start, info.end);
  const putRes = await bucket.put(info.key, gzipBytes, {
    httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
    customMetadata: { row_count: String(info.rowCount), day },
  });
  if (!putRes) throw new Error(`R2 put returned no result for ${info.key}`);
  if (typeof bucket.head === "function") {
    const stored = await bucket.head(info.key);
    if (!archiveHeadMatches(stored, info.rowCount)) {
      throw new Error(`R2 archive verification failed for ${info.key}`);
    }
  }
  return { ...info, archived: true, uploaded: true };
}

// Check every completed UTC day. Already-valid archives do not count toward
// the upload cap. After ARCHIVE_MAX_DAYS_PER_RUN puts, later missing days wait.
export async function archiveCompletedChecks(db, bucket, nowMs) {
  if (!bucket) return { bound: false, archived: [], failed: [], keys: [] };
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const { results = [] } = await db
    .prepare(
      `SELECT DISTINCT substr(checked_at, 1, 10) AS day
       FROM checks WHERE checked_at < ?1
       ORDER BY day`,
    )
    .bind(`${today}T00:00:00.000Z`)
    .all();
  const archived = [];
  const failed = [];
  const keys = [];
  let uploads = 0;
  for (const row of results) {
    const day = row.day;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    try {
      const info = await inspectDay(db, bucket, day);
      if (info.archived) {
        keys.push(info.key);
        archived.push(day);
        continue;
      }
      if (uploads >= ARCHIVE_MAX_DAYS_PER_RUN) continue;
      uploads++;
      const stored = await uploadDay(db, bucket, day, info);
      keys.push(stored.key);
      archived.push(day);
    } catch (err) {
      failed.push(day);
      console.error("mcp-status: archive failed for", day, err instanceof Error ? err.message : String(err));
    }
  }
  return { bound: true, archived, failed, keys };
}

export function securityArchiveKey(day) {
  const [year, month] = String(day).split("-");
  return `security/${year}/${month}/${day}.ndjson.gz`;
}

function securityNdjsonLine(row) {
  return JSON.stringify({
    remote_id: row.remote_id,
    server_name: row.server_name,
    seen_at: row.seen_at,
    rule_id: row.rule_id,
    severity: row.severity,
    list_hash: row.list_hash ?? null,
  });
}

async function countSecurityDay(db, start, end) {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM security_events WHERE seen_at >= ?1 AND seen_at < ?2")
    .bind(start, end)
    .first();
  return Number(row?.n) || 0;
}

async function gzipSecurityDay(db, start, end) {
  const gzip = new CompressionStream("gzip");
  const writer = gzip.writable.getWriter();
  const reader = gzip.readable.getReader();
  const chunks = [];
  let total = 0;
  const drain = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  })();
  const encoder = new TextEncoder();
  let cursorAt = null;
  let cursorId = 0;
  while (true) {
    const { results = [] } = cursorAt
      ? await db
          .prepare(
            `SELECT id, remote_id, server_name, seen_at, rule_id, severity, list_hash
             FROM security_events
             WHERE seen_at >= ?1 AND seen_at < ?2
               AND (seen_at, id) > (?3, ?4)
             ORDER BY seen_at, id
             LIMIT ?5`,
          )
          .bind(start, end, cursorAt, cursorId, ARCHIVE_PAGE_SIZE)
          .all()
      : await db
          .prepare(
            `SELECT id, remote_id, server_name, seen_at, rule_id, severity, list_hash
             FROM security_events
             WHERE seen_at >= ?1 AND seen_at < ?2
             ORDER BY seen_at, id
             LIMIT ?3`,
          )
          .bind(start, end, ARCHIVE_PAGE_SIZE)
          .all();
    if (!results.length) break;
    const last = results[results.length - 1];
    cursorAt = last.seen_at;
    cursorId = last.id;
    await writer.write(encoder.encode(`${results.map(securityNdjsonLine).join("\n")}\n`));
    if (results.length < ARCHIVE_PAGE_SIZE) break;
  }
  await writer.close();
  await drain;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function archiveCompletedSecurityEvents(db, bucket, nowMs) {
  if (!bucket) return { bound: false, archived: [], failed: [], keys: [] };
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const { results = [] } = await db
    .prepare(
      `SELECT DISTINCT substr(seen_at, 1, 10) AS day
       FROM security_events WHERE seen_at < ?1
       ORDER BY day`,
    )
    .bind(`${today}T00:00:00.000Z`)
    .all();
  const archived = [];
  const failed = [];
  const keys = [];
  let uploads = 0;
  for (const row of results) {
    const day = row.day;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const key = securityArchiveKey(day);
    const { start, end } = dayBounds(day);
    try {
      const rowCount = await countSecurityDay(db, start, end);
      if (rowCount <= 0) {
        archived.push(day);
        keys.push(key);
        continue;
      }
      if (typeof bucket.head === "function") {
        const existing = await bucket.head(key);
        if (archiveHeadMatches(existing, rowCount)) {
          keys.push(key);
          archived.push(day);
          continue;
        }
      }
      if (uploads >= ARCHIVE_MAX_DAYS_PER_RUN) continue;
      uploads++;
      const gzipBytes = await gzipSecurityDay(db, start, end);
      const putRes = await bucket.put(key, gzipBytes, {
        httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
        customMetadata: { row_count: String(rowCount), day },
      });
      if (!putRes) throw new Error(`R2 put returned no result for ${key}`);
      if (typeof bucket.head === "function") {
        const stored = await bucket.head(key);
        if (!archiveHeadMatches(stored, rowCount)) throw new Error(`R2 archive verification failed for ${key}`);
      }
      keys.push(key);
      archived.push(day);
    } catch (err) {
      failed.push(day);
      console.error("mcp-status: security archive failed for", day, err instanceof Error ? err.message : String(err));
    }
  }
  return { bound: true, archived, failed, keys };
}
