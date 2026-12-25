// Print the Worker version id that is serving traffic.
// Accepts `wrangler deployments status --json` (one deployment) or
// `wrangler deployments list --json` (oldest first). Uses versions[].version_id,
// not the deployment id.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function currentWorkerVersionId(raw) {
  const deployment = Array.isArray(raw)
    ? [...raw].sort((a, b) => String(a?.created_on || "").localeCompare(String(b?.created_on || ""))).at(-1)
    : raw;
  const versions = Array.isArray(deployment?.versions) ? deployment.versions : [];
  const live = versions.find((entry) => entry?.percentage === 100)
    || [...versions].sort((a, b) => (b?.percentage || 0) - (a?.percentage || 0))[0];
  const version = live?.version_id;
  if (typeof version !== "string" || !version) {
    throw new Error("Could not read the current Worker version id.");
  }
  return version;
}

const entry = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (entry) {
  const path = process.argv[2];
  if (!path) {
    console.error("Usage: node scripts/current-worker-version.mjs <deployments.json>");
    process.exit(1);
  }
  try {
    console.log(currentWorkerVersionId(JSON.parse(readFileSync(path, "utf8"))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
