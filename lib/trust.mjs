// Trust signals computed from registry metadata already in hand. No extra
// network calls: no GitHub fan-out, no made-up scores.

const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/;
// Hostname labels: letters, digits, hyphens; no empty, leading, or trailing hyphen.
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Bare public and shared-hosting suffixes. A reverse-DNS namespace may use one
// of these only when a tenant label is present (io.github.alice -> alice.github.io).
const CC_REGISTRY_LABELS = new Set([
  "co",
  "com",
  "org",
  "net",
  "gov",
  "edu",
  "ac",
  "ne",
  "or",
  "go",
  "mil",
  "sch",
  "nom",
  "asn",
  "id",
  "info",
  "biz",
]);
const PUBLIC_SUFFIXES = new Set([
  "github.io",
  "gitlab.io",
  "bitbucket.io",
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.nz",
  "com.br",
  "co.in",
  "co.za",
  "workers.dev",
  "pages.dev",
  "r2.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "appspot.com",
  "azurewebsites.net",
  "fly.dev",
  "onrender.com",
  "railway.app",
  "run.app",
  "web.app",
  "firebaseapp.com",
  "trycloudflare.com",
  "ngrok-free.app",
  "ngrok.io",
  "deno.dev",
  "replit.app",
  "glitch.me",
  "surge.sh",
  "amazonaws.com",
  "cloudfront.net",
  "fastly.net",
]);

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Reverse-DNS namespace to vendor domain: com.stripe -> stripe.com.
// Empty or invalid labels are rejected rather than stripped. A bare public
// suffix such as io.github or uk.co is not a vendor domain.
export function vendorDomainOf(name) {
  if (typeof name !== "string") return null;
  const slash = name.indexOf("/");
  if (slash <= 0) return null;
  const namespace = name.slice(0, slash).toLowerCase();
  if (!namespace || namespace.startsWith(".") || namespace.endsWith(".")) return null;
  const labels = namespace.split(".");
  if (labels.length < 2) return null;
  if (labels.some((label) => !DNS_LABEL_RE.test(label))) return null;
  const domain = labels.slice().reverse().join(".");
  if (PUBLIC_SUFFIXES.has(domain) || isBareCcPublicSuffix(domain)) return null;
  return domain;
}

// com.mx, co.uk, and similar 2-label ccTLD registries are not vendor domains
// unless the namespace also carries a tenant label (acme.com.mx).
function isBareCcPublicSuffix(domain) {
  const parts = domain.split(".");
  return parts.length === 2 && parts[1].length === 2 && CC_REGISTRY_LABELS.has(parts[0]);
}

export function hostnameOf(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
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

// Compares the publisher's own namespace domain with the publisher's own
// endpoint hosts. It never looks at any vendor the server is about, so a
// third-party wrapper hosted on its publisher's domain is true here.
export function endpointMatchesPublisherDomain(name, remotes) {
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

// When the registry entry last changed: updatedAt, then publishedAt. No source
// repository is read. Never invent a date.
export function registryEntryUpdatedAt(updatedAt, publishedAt) {
  return isoTimestampOrNull(updatedAt) ?? isoTimestampOrNull(publishedAt);
}

// One plain definition per easily misread field, sent once per result.
export const TRUST_FIELD_NOTES = Object.freeze({
  endpoint_matches_publisher_domain:
    "true means an endpoint host is on the domain in the publisher's own namespace. It does not mean the publisher is the official vendor of the product. Use official and officialStatus for that.",
  registry_entry_updated_at:
    "When the registry entry last changed (or was published). It is not source repository activity.",
  official_vendor_domain_match:
    "Deprecated alias of endpoint_matches_publisher_domain. Despite the name, it does NOT mean official vendor.",
  repo_last_updated:
    "Deprecated alias of registry_entry_updated_at. Despite the name, no repository was read.",
});

export function trustOf(release, updatedAt) {
  const endpointMatches = endpointMatchesPublisherDomain(release?.name, release?.remotes);
  const entryUpdatedAt = registryEntryUpdatedAt(updatedAt, release?.publishedAt);
  return {
    endpoint_matches_publisher_domain: endpointMatches,
    registry_entry_updated_at: entryUpdatedAt,
    // Deprecated aliases, kept for existing callers. See TRUST_FIELD_NOTES.
    official_vendor_domain_match: endpointMatches,
    repo_last_updated: entryUpdatedAt,
  };
}
