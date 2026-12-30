import { readFileSync } from "node:fs";

export function validateSeed(entries) {
  const ids = new Set();
  if (!Array.isArray(entries) || !entries.length) throw new Error("Missing seed entries");
  for (const entry of entries) {
    if (!entry.id || ids.has(entry.id)) throw new Error("Missing or duplicate id");
    ids.add(entry.id);
    if (entry.review_status !== "unreviewed" || entry.visibility !== "private") {
      throw new Error("Only private unreviewed entries allowed");
    }
    if (!entry.sources?.length || !entry.sources.every(s => URL.canParse(s.url) && /^https?:\/\//.test(s.url))) {
      throw new Error("Missing source URL");
    }
  }
  return entries;
}

export function loadSeed(file = new URL("./known-issues.json", import.meta.url)) {
  return validateSeed(JSON.parse(readFileSync(file, "utf8")));
}

function packageKey(ecosystem, name) {
  if (typeof ecosystem !== "string" || typeof name !== "string") return null;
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
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return "unknown";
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
