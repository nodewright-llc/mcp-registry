// Retention: drop or export both private tables (nologin_private and
// known_issues_private) to private storage after the trial ends on 2027-01-13.
// Ryan approves and applies any live data deletion.
import { NOLOGIN_CLASSIFIER_VERSION, NOLOGIN_CONFIRM_MS } from "./config.mjs";
import { OPTOUT_HOST_SQL } from "./db.mjs";

export async function nologinReady(db) {
  try {
    return !!(await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='nologin_private'").first());
  } catch (err) {
    if (/no such table|no such column/i.test(String(err))) return false;
    throw err;
  }
}

export function planNologinWrite(previous, observed, checkedAt, version) {
  if (!observed) return null;
  const same = previous?.label === observed.label &&
    previous.stage === observed.stage && previous.http_status === observed.httpStatus &&
    previous.list_hash === observed.listHash && previous.classifier_version === version;
  let confirmed = same ? previous.confirmed_at : null;
  if (same) {
    if (confirmed || Date.parse(checkedAt) - Date.parse(previous.first_seen_at) < NOLOGIN_CONFIRM_MS) return null;
    confirmed = checkedAt;
  }
  let prevSignin = previous?.prev_signin ?? 0;
  if (observed.label === "signin_required") prevSignin = 0;
  else if (previous?.label === "signin_required") prevSignin = 1;
  return {
    label: observed.label,
    stage: observed.stage,
    http_status: observed.httpStatus,
    tool_count: observed.toolCount,
    write_tool_count: observed.writeToolCount,
    priority_tool_count: observed.priorityToolCount,
    list_hash: observed.listHash,
    reasons_json: JSON.stringify(observed.reasons),
    prev_signin: prevSignin,
    first_seen_at: same ? previous.first_seen_at : checkedAt,
    last_seen_at: checkedAt,
    confirmed_at: confirmed,
    classifier_version: version,
  };
}

// Fixed column allowlist deliberately excludes the owner's override.
const columns = [
  "server_name", "label", "stage", "http_status", "tool_count", "write_tool_count",
  "priority_tool_count", "list_hash", "reasons_json", "prev_signin", "first_seen_at",
  "last_seen_at", "confirmed_at", "classifier_version",
];
const upsert = () => `
  INSERT INTO nologin_private (remote_id, ${columns.join(", ")})
  SELECT r.id, ${columns.map(key => "json_extract(j.value, '$." + key + "')").join(", ")}
  FROM json_each(?1) j JOIN remotes r ON r.id = json_extract(j.value, '$.remote_id')
  JOIN servers s ON s.name = r.server_name
  WHERE r.last_checked_at = ?2 AND s.opted_out = 0
    AND NOT ${OPTOUT_HOST_SQL("r.host")}
  ON CONFLICT(remote_id) DO UPDATE SET ${columns.map(key => key + " = excluded." + key).join(", ")}`;

const cleanup = () => `
  DELETE FROM nologin_private
  WHERE remote_id IN (SELECT r.id FROM remotes r WHERE ${OPTOUT_HOST_SQL("r.host")})
     OR server_name IN (SELECT name FROM servers WHERE opted_out = 1)`;

export async function writeNologin(db, batch, results, applied, startedAt) {
  const read = await db.prepare(
    "SELECT * FROM nologin_private WHERE remote_id IN (SELECT value FROM json_each(?1))",
  ).bind(JSON.stringify(batch.map(remote => remote.id))).all();
  if (read?.success === false || !Array.isArray(read?.results)) throw new Error("private evidence read failed");
  const previous = new Map(read.results.map(row => [row.remote_id, row]));
  const writes = [];
  batch.forEach(({ id, server_name }, i) => {
    if (!applied.has(id)) return;
    const row = planNologinWrite(previous.get(id), results[i]?.nologin, startedAt, NOLOGIN_CLASSIFIER_VERSION);
    if (row) writes.push({ remote_id: id, server_name, ...row });
  });
  if (!writes.length) return;
  const [result] = await db.batch([db.prepare(upsert()).bind(JSON.stringify(writes), startedAt)]);
  if (!result || result.success === false) throw new Error("private evidence batch failed");
}

export async function cleanupNologin(db) {
  if (!await nologinReady(db)) return;
  const result = await db.prepare(cleanup()).run();
  if (result.success === false) throw new Error("private evidence cleanup failed");
}
