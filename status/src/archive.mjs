// Cold archive of completed UTC days of raw `checks` to R2 as gzipped NDJSON.
// Zero npm dependencies: CompressionStream('gzip') is a Web Standard.
// Key: checks/YYYY/MM/YYYY-MM-DD.ndjson.gz
//
// If ARCHIVE_BUCKET is not bound (local/tests), this skips the upload and
// returns { bound: false }. Callers then prune by age as usual.
// If the bucket is bound, a day is listed in `archived` only after a verified
// object exists (head size and row_count match D1, or put() returned a result).
// Failed days stay in D1. At most ARCHIVE_MAX_DAYS_PER_RUN days per daily run.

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

function ndjsonStream(db, start, end) {
  let cursorAt = null;
  let cursorId = null;
  let finished = false;
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      if (finished) {
        controller.close();
        return;
      }
      const page = cursorAt
        ? await db
            .prepare(
              `SELECT remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash
               FROM checks
               WHERE checked_at >= ?1 AND checked_at < ?2
                 AND (checked_at > ?3 OR (checked_at = ?3 AND remote_id > ?4))
               ORDER BY checked_at, remote_id
               LIMIT ?5`,
            )
            .bind(start, end, cursorAt, cursorId, ARCHIVE_PAGE_SIZE)
            .all()
        : await db
            .prepare(
              `SELECT remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash
               FROM checks
               WHERE checked_at >= ?1 AND checked_at < ?2
               ORDER BY checked_at, remote_id
               LIMIT ?3`,
            )
            .bind(start, end, ARCHIVE_PAGE_SIZE)
            .all();
      const results = page.results ?? [];
      if (!results.length) {
        finished = true;
        controller.close();
        return;
      }
      const last = results[results.length - 1];
      cursorAt = last.checked_at;
      cursorId = last.remote_id;
      controller.enqueue(encoder.encode(`${results.map(ndjsonLine).join("\n")}\n`));
      if (results.length < ARCHIVE_PAGE_SIZE) {
        finished = true;
        controller.close();
      }
    },
  });
}

async function archiveDay(db, bucket, day) {
  const key = archiveKey(day);
  const { start, end } = dayBounds(day);
  const rowCount = await countDay(db, start, end);
  if (rowCount <= 0) return key;
  if (typeof bucket.head === "function") {
    const existing = await bucket.head(key);
    if (archiveHeadMatches(existing, rowCount)) return key;
  }
  const gzipped = ndjsonStream(db, start, end).pipeThrough(new CompressionStream("gzip"));
  const putRes = await bucket.put(key, gzipped, {
    httpMetadata: { contentType: "application/gzip" },
    customMetadata: { row_count: String(rowCount), day },
  });
  if (!putRes) throw new Error(`R2 put returned no result for ${key}`);
  if (typeof bucket.head === "function") {
    const stored = await bucket.head(key);
    if (!archiveHeadMatches(stored, rowCount)) {
      throw new Error(`R2 archive verification failed for ${key}`);
    }
  }
  return key;
}

// Archive up to ARCHIVE_MAX_DAYS_PER_RUN completed UTC days, oldest first.
export async function archiveCompletedChecks(db, bucket, nowMs) {
  if (!bucket) return { bound: false, archived: [], failed: [], keys: [] };
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const { results = [] } = await db
    .prepare(
      `SELECT DISTINCT substr(checked_at, 1, 10) AS day
       FROM checks WHERE checked_at < ?1
       ORDER BY day
       LIMIT ?2`,
    )
    .bind(`${today}T00:00:00.000Z`, ARCHIVE_MAX_DAYS_PER_RUN)
    .all();
  const archived = [];
  const failed = [];
  const keys = [];
  for (const row of results) {
    const day = row.day;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    try {
      keys.push(await archiveDay(db, bucket, day));
      archived.push(day);
    } catch (err) {
      failed.push(day);
      console.error("mcp-status: archive failed for", day, err instanceof Error ? err.message : String(err));
    }
  }
  return { bound: true, archived, failed, keys };
}
