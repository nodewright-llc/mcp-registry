// The parts of the MCP Worker's core (lib/core.mjs) the status Worker reuses:
// the official-vendor allowlist and labeling, the 500-character text cap, and
// the registry client (origin lock, 1 MB cap, retries). Imported, not copied.

export {
  OFFICIAL_NAMESPACES,
  UNTRUSTED_THIRD_PARTY_LABEL,
  capText,
  isTestOrTemplateName,
  officialVendorsOf,
  publisherOf,
  repoOwnerMismatch,
  registryFetch,
  setPackageVersion,
  toListRelease,
} from "../../lib/core.mjs";

// Same as lib/core.mjs serverOf (a registry list item is { server, _meta }).
export function serverOf(item) {
  const isRecord = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  return isRecord(item) && isRecord(item.server) ? item.server : item || {};
}
