// Deterministic mcp-lock.json serializer and strict validator.

import { readFileSync, writeFileSync } from "node:fs";

export const LOCKFILE_VERSION = 1;
export const DEFAULT_LOCKFILE = "mcp-lock.json";

export class LockfileError extends Error {
  constructor(message) {
    super(message);
    this.name = "LockfileError";
  }
}

export function toPinnedEntry(record) {
  return {
    id: record.id,
    slug: record.slug,
    remote_url: record.remote_url ?? null,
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
  const sorted = [...records].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const servers = {};
  for (const rec of sorted) {
    servers[rec.id] = toPinnedEntry(rec);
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
  for (const [key, entry] of Object.entries(data.servers)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new LockfileError(`Lockfile ${sourcePath} has a malformed server entry for "${key}".`);
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new LockfileError(`Lockfile ${sourcePath} entry "${key}" is missing a valid "id".`);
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
    throw new LockfileError(`Invalid JSON in lockfile ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return validateLockfile(parsed, filePath);
}

export function writeLockfile(filePath, lockfile) {
  writeFileSync(filePath, serializeLockfile(lockfile), "utf8");
}
