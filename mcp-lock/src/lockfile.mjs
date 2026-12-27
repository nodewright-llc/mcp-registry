// Deterministic mcp-lock.json serializer and strict validator.

import { readFileSync, writeFileSync } from "node:fs";
import { validatePublicRemoteUrl } from "./discover.mjs";
import { sanitizeServerIdentifier } from "./cli.mjs";

export const LOCKFILE_VERSION = 1;
export const DEFAULT_LOCKFILE = "mcp-lock.json";

export class LockfileError extends Error {
  constructor(message) {
    super(message);
    this.name = "LockfileError";
  }
}

function safePinnedUrl(record) {
  const url = record.remote_url ?? null;
  if (url === null) return null;
  const check = validatePublicRemoteUrl(url);
  if (!check.ok) {
    throw new LockfileError(`Refusing to pin server "${record.id}": its remote URL is not safe to store (${check.reason}).`);
  }
  return url;
}

export function toPinnedEntry(record) {
  return {
    id: record.id,
    slug: record.slug,
    remote_url: safePinnedUrl(record),
    repo_url: record.repo_url ?? null,
    official: Boolean(record.official),
    repo_owner_mismatch: Boolean(record.repo_owner_mismatch),
    tier: typeof record.tier === "number" ? record.tier : null,
    auth_mode: record.auth_mode ?? null,
    tool_count: typeof record.tool_count === "number" ? record.tool_count : null,
    schema_hash: record.schema_hash ?? null,
    spec_version: record.spec_version ?? null,
    observed_at: record.observed_at ?? null,
  };
}

export function buildLockfile({ api, records, generatedAt = new Date().toISOString() }) {
  // Count how many records share each server id so multi-endpoint servers keep distinct keys
  const counts = new Map();
  for (const rec of records) {
    counts.set(rec.id, (counts.get(rec.id) ?? 0) + 1);
  }
  const keyed = records.map((rec) => ({
    key: (counts.get(rec.id) ?? 0) > 1 && rec.remote_url ? `${rec.id}#${rec.remote_url}` : rec.id,
    entry: toPinnedEntry(rec),
  }));
  keyed.sort((a, b) => a.key.localeCompare(b.key));
  const servers = {};
  for (const { key, entry } of keyed) {
    if (Object.prototype.hasOwnProperty.call(servers, key)) {
      throw new LockfileError(`Duplicate lockfile entry key generated for "${key}".`);
    }
    servers[key] = entry;
  }
  return {
    lockfileVersion: LOCKFILE_VERSION,
    api,
    generatedAt,
    servers,
  };
}

export function serializeLockfile(lockfile) {
  return `${JSON.stringify(lockfile, null, 2)}\n`;
}

export function validateLockfile(data, sourcePath = DEFAULT_LOCKFILE) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new LockfileError(`Lockfile ${sourcePath} must be a JSON object.`);
  }
  if (data.lockfileVersion !== LOCKFILE_VERSION) {
    throw new LockfileError(
      `Unsupported lockfileVersion in ${sourcePath}: expected ${LOCKFILE_VERSION}, got ${String(data.lockfileVersion)}.`,
    );
  }
  if (!data.servers || typeof data.servers !== "object" || Array.isArray(data.servers)) {
    throw new LockfileError(`Lockfile ${sourcePath} is missing a valid "servers" object.`);
  }
  const entries = Object.entries(data.servers);
  if (entries.length === 0) {
    throw new LockfileError(`Lockfile ${sourcePath} contains no pinned servers. Run "mcp-lock init" first.`);
  }
  for (const [key, entry] of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new LockfileError(`Lockfile ${sourcePath} has a malformed server entry for "${key}".`);
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new LockfileError(`Lockfile ${sourcePath} entry "${key}" is missing a valid "id".`);
    }
    const safeId = sanitizeServerIdentifier(entry.id);
    if (!safeId.ok) {
      throw new LockfileError(`Lockfile ${sourcePath} has an unsafe server id (${safeId.display}): ${safeId.reason}`);
    }
    if (typeof entry.slug !== "string" || !entry.slug.trim()) {
      throw new LockfileError(`Lockfile ${sourcePath} entry "${key}" is missing a valid "slug".`);
    }
  }
  return data;
}

export function readLockfile(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new LockfileError(`Could not read lockfile ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LockfileError(`Invalid JSON in lockfile ${filePath}.`);
  }
  return validateLockfile(parsed, filePath);
}

export function writeLockfile(filePath, lockfile) {
  writeFileSync(filePath, serializeLockfile(lockfile), "utf8");
}
