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

export function isXAdsUptimeUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return host === "ads-api.x.com" && url.pathname.replace(/\/+$/, "") === "/mcp";
  } catch {
    return false;
  }
}
