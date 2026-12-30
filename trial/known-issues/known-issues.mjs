import { resolve, sep } from "node:path";
import { readFileSync, realpathSync } from "node:fs";

const nonempty = value => typeof value === "string" && value.trim().length > 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isVersion = value => nonempty(value) && /^\d+\.\d+\.\d+$/.test(value);
const boundary = value => value === null || isVersion(value);
const date = value => nonempty(value) && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const ascii = value => nonempty(value) && /^[\x00-\x7f]+$/.test(value);
const packages = list => Array.isArray(list) && list.every(p =>
  object(p) && ascii(p.ecosystem) && ascii(p.name));
const repositories = list => Array.isArray(list) && list.every(nonempty);

export function validateSeed(entries) {
  const ids = new Set();
  if (!Array.isArray(entries) || !entries.length) throw new Error("Missing seed entries");
  for (const entry of entries) {
    if (!object(entry) || !nonempty(entry.id) || ids.has(entry.id)) throw new Error("Missing or duplicate id");
    ids.add(entry.id);
    if (entry.review_status !== "unreviewed" || entry.visibility !== "private") {
      throw new Error("Only private unreviewed entries allowed");
    }
    function check(field, valid) {
      if (!valid) throw new Error(entry.id + " missing or invalid " + field);
    }
    for (const key of ["title", "kind", "conditions"]) check(key, nonempty(entry[key]));
    check("checked_at", date(entry.checked_at));
    check("packages", packages(entry.packages) && entry.packages.length);
    check("repositories", repositories(entry.repositories));
    if ("excluded_packages" in entry) check("excluded_packages", packages(entry.excluded_packages));
    if ("excluded_repositories" in entry) check("excluded_repositories", repositories(entry.excluded_repositories));
    const { affected, status, sources } = entry;
    check("affected", object(affected) && isVersion(affected.introduced) &&
      boundary(affected.last_affected) && boundary(affected.fixed_version));
    check("status", object(status) && nonempty(status.code) && nonempty(status.text) &&
      boundary(status.fixed_version) && date(status.as_of));
    check("sources", Array.isArray(sources) && sources.length && sources.every(s =>
      object(s) && nonempty(s.publisher) && nonempty(s.url) && s.url.startsWith("https://") &&
      URL.canParse(s.url) && date(s.date)));
  }
  return entries;
}

const root = resolve(import.meta.dirname, "../..");

function outsideRepo(path) {
  if (path === root || path.startsWith(root + sep)) {
    throw new Error("Trial data must stay outside the repository");
  }
  return path;
}

export function privateFilePath(file) {
  return outsideRepo(realpathSync(outsideRepo(resolve(file))));
}

export async function loadKnownIssuesFromD1(db) {
  const unavailable = reason => ({ available: false, reason, entries: [] });
  if (typeof db?.prepare !== "function") return unavailable("no_database");
  let result;
  try {
    result = await db.prepare(
      "SELECT id, entry_json, review_status, visibility FROM known_issues_private ORDER BY id"
    ).all();
  } catch (error) {
    if (/no such table/i.test(error?.message ?? error)) return unavailable("table_missing");
    throw error;
  }

  const entries = [];
  // Local SQLite returns an array, D1 wraps it in results.
  for (const row of result.results ?? result) {
    if (row.review_status !== "unreviewed" || row.visibility !== "private") continue;
    let entry;
    try { entry = JSON.parse(row.entry_json); } catch { continue; }
    if (entry?.id === row.id) entries.push(entry);
  }
  if (!entries.length) return { available: true, reason: "empty", entries };
  try {
    validateSeed(entries);
  } catch {
    return unavailable("invalid_rows");
  }
  return { available: true, reason: "ok", entries };
}

export function loadSeed(file) {
  if (!nonempty(file)) throw new Error("A private seed path is required");
  const path = privateFilePath(file);
  return validateSeed(JSON.parse(readFileSync(path, "utf8")));
}

function packageKey(ecosystem, name) {
  if (!ascii(ecosystem) || !ascii(name)) return null;
  const type = ecosystem.toLowerCase();
  const normalized = type === "pypi" ? name.toLowerCase().replace(/[-_.]+/g, "-")
    : type === "npm" ? name.toLowerCase() : name;
  return JSON.stringify([type, normalized]);
}

function repositoryKey(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.replace(/^git\+/i, "");
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
  return url.host + (url.hostname === "github.com" ? path.toLowerCase() : path);
}

function compare(a, b) {
  const right = b.split(".");
  for (const [i, part] of a.split(".").entries()) {
    const difference = BigInt(part) - BigInt(right[i]);
    if (difference) return Number(difference);
  }
  return 0;
}

function versionState(version, { introduced, last_affected, fixed_version }) {
  if (!isVersion(version)) return "unknown";
  if (compare(version, introduced) < 0 ||
      (last_affected && compare(version, last_affected) > 0) ||
      (fixed_version && compare(version, fixed_version) >= 0)) return "outside_affected_range";
  return "in_affected_range";
}

export function buildReport(entries, input) {
  validateSeed(entries);
  const servers = Array.isArray(input) ? input : input?.servers;
  if (!Array.isArray(servers)) throw new Error("Expected a registry list");
  const matches = [];
  const leads = [];
  for (const item of servers) {
    if (!item) continue;
    const server = item.server ?? item;
    const repo = repositoryKey(server.repository?.url ?? server.repository);
    const packages = Array.isArray(server.packages)
      ? server.packages.filter(pkg => pkg && typeof pkg === "object" && !Array.isArray(pkg))
      : [];
    for (const entry of entries) {
      const includesPackage = (list, pkg) => list.some(p =>
        packageKey(p.ecosystem, p.name) === packageKey(pkg.registryType, pkg.identifier));
      const exact = packages.filter(pkg => includesPackage(entry.packages, pkg));
      // Exclusions only apply when the listing does not declare the entry's exact package.
      if (!exact.length && (packages.some(pkg => includesPackage(entry.excluded_packages ?? [], pkg)) ||
          (repo && entry.excluded_repositories?.map(repositoryKey).includes(repo)))) continue;

      const result = { id: entry.id, listing: server.name, review_status: entry.review_status, visibility: entry.visibility };
      for (const pkg of exact) {
        matches.push({ ...result, ecosystem: pkg.registryType, package: pkg.identifier,
          version: pkg.version ?? null, version_state: versionState(pkg.version, entry.affected) });
      }
      if (!exact.length && repo && entry.repositories.map(repositoryKey).includes(repo)) {
        leads.push({ ...result, type: "repository_lead", confidence: "low", repository: repo });
      }
    }
  }
  return { matches, leads };
}
