// Trust signals computed from registry metadata already in hand. No extra
// network calls: no GitHub fan-out, no made-up scores.

const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Reverse-DNS namespace to vendor domain: com.stripe -> stripe.com.
// io.github.<login> is a GitHub owner, not a vendor domain.
export function vendorDomainOf(name) {
  if (typeof name !== "string") return null;
  const slash = name.indexOf("/");
  if (slash <= 0) return null;
  const namespace = name.slice(0, slash).toLowerCase();
  if (!namespace || namespace.startsWith("io.github.")) return null;
  const labels = namespace.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  return labels.reverse().join(".");
}

export function hostnameOf(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase().replace(/\.$/, "");
    return host || null;
  } catch {
    return null;
  }
}

// Exact host or a subdomain of domain. "evil-stripe.com" does not match
// "stripe.com"; "stripe.com.evil.test" does not match "stripe.com".
export function hostMatchesDomain(hostname, domain) {
  if (typeof hostname !== "string" || typeof domain !== "string") return false;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const vendor = domain.toLowerCase().replace(/\.$/, "");
  if (!host || !vendor) return false;
  return host === vendor || host.endsWith(`.${vendor}`);
}

export function officialVendorDomainMatch(name, remotes) {
  const domain = vendorDomainOf(name);
  if (!domain) return false;
  const list = Array.isArray(remotes) ? remotes : [];
  for (const remote of list) {
    const url = isRecord(remote) ? remote.url : null;
    const host = hostnameOf(url);
    if (host && hostMatchesDomain(host, domain)) return true;
  }
  return false;
}

export function isoTimestampOrNull(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 40 || !RFC3339_RE.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? text : null;
}

// Prefer registry updatedAt, then publishedAt. Never invent a date.
export function repoLastUpdated(updatedAt, publishedAt) {
  return isoTimestampOrNull(updatedAt) ?? isoTimestampOrNull(publishedAt);
}

export function trustOf(release, updatedAt) {
  return {
    official_vendor_domain_match: officialVendorDomainMatch(release?.name, release?.remotes),
    repo_last_updated: repoLastUpdated(updatedAt, release?.publishedAt),
  };
}
