// Path lists for the two Cloudflare Workers. Keep these in step with what
// each Worker actually bundles. The status Worker imports
// remote/community-install.mjs from status/src/html.mjs.

export const MCP_WORKER_PATHS = [
  "wrangler.toml",
  "package.json",
  "remote/",
  "lib/",
  "skills/",
];

export const STATUS_WORKER_PATHS = [
  "status/",
  "lib/",
  "skills/",
  "package.json",
  "remote/community-install.mjs",
];

export function fileMatches(file, patterns) {
  return patterns.some((pattern) => (
    pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern
  ));
}

export function workersForFiles(files) {
  return {
    mcp: files.some((file) => fileMatches(file, MCP_WORKER_PATHS)),
    status: files.some((file) => fileMatches(file, STATUS_WORKER_PATHS)),
  };
}
