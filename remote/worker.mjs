// Cloudflare Workers entry for the remote MCP endpoint. wrangler bundles this
// file with esbuild, which inlines package.json, so the version comes from the
// same place as the npm package. Deploy config: wrangler.toml at the repo root.

import pkg from "../package.json";
import { setPackageVersion } from "../lib/core.mjs";
import { handleMcpHttp } from "./http.mjs";

setPackageVersion(pkg.version);

export default {
  async fetch(request) {
    return handleMcpHttp(request);
  },
};
