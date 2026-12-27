// Cold archive of completed UTC days of raw `checks` to R2 as gzipped NDJSON.
// Zero npm dependencies: CompressionStream('gzip') is a Web Standard.
// Key: checks/YYYY/MM/YYYY-MM-DD.ndjson.gz
//
// If ARCHIVE_BUCKET is not bound (local/tests), this skips the upload and
// returns { bound: false }. Callers then prune by age as usual.
// If the bucket is bound, a day is listed in `archived` only after head()
// finds the object or put() succeeds. Failed days stay in D1.

const DAY_MS = 24 * 3600_000;

export function archiveKey(day) {
  const [year, month] = String(day).split("-");
  return `checks/${year}/${month}/${day}.ndjson.gz`;
}

export async function gzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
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

async function archiveDay(db, bucket, day) {
  const key = archiveKey(day);
  if (typeof bucket.head === "function") {
    const existing = await bucket.head(key);
    if (existing) return key;
  }
  const start = `${day}T00:00:00.000Z`;
  const endMs = Date.parse(start) + DAY_MS;
  const end = new Date(endMs).toISOString();
  const { results = [] } = await db
    .prepare(
      `SELECT remote_id, checked_at, auth_hint, http_status, latency_ms, ok, spec_version, tool_count, list_hash
       FROM checks WHERE checked_at >= ?1 AND checked_at < ?2
       ORDER BY remote_id, checked_at`,
    )
    .bind(start, end)
    .all();
  const body = results.length ? `${results.map(ndjsonLine).join("\n")}\n` : "";
  const gz = await gzipBytes(new TextEncoder().encode(body));
  await bucket.put(key, gz, { httpMetadata: { contentType: "application/gzip" } });
  return key;
}

// Archive every completed UTC day that still has raw checks. Re-running is
// safe: an existing object is left in place.
export async function archiveCompletedChecks(db, bucket, nowMs) {
  if (!bucket) return { bound: false, archived: [], failed: [], keys: [] };
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const { results = [] } = await db
    .prepare("SELECT DISTINCT substr(checked_at, 1, 10) AS day FROM checks WHERE checked_at < ?1 ORDER BY day")
    .bind(`${today}T00:00:00.000Z`)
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
