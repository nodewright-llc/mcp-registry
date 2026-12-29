// A manually pinned endpoint that is not listed in the official MCP Registry.
// Its name has no namespace slash, so it cannot collide with registry names.
export const PINNED_X_ADS = Object.freeze({
  name: "x-ads-mcp-pinned",
  title: "X Ads MCP",
  url: "https://ads-api.x.com/mcp",
  label: "Uptime only. Not in the official MCP Registry. Tool changes not tracked because sign-in is required.",
});

export function isPinnedXAds(server) {
  return server?.name === PINNED_X_ADS.name;
}

// Cross-name remote identity: lowercase scheme/host, strip a non-root trailing slash.
export function remoteDedupKey(url) {
  try {
    const parsed = new URL(String(url).trim());
    const path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
  } catch {
    return String(url ?? "").trim().toLowerCase();
  }
}

export function isUptimeOnlyRemote(remote) {
  return remote.server_name === PINNED_X_ADS.name || remoteDedupKey(remote.url) === remoteDedupKey(PINNED_X_ADS.url);
}
