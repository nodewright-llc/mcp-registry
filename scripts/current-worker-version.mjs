// Print the Worker version id that is serving traffic.
// Accepts `wrangler deployments status --json` (one deployment) or
// `wrangler deployments list --json` (oldest first). Uses versions[].version_id,
// not the deployment id. The id must be a UUID.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FAIL = "Could not read the current Worker version id.";

export function currentWorkerVersionId(raw) {
  const deployment = Array.isArray(raw)
    ? [...raw].sort((a, b) => String(a?.created_on || "").localeCompare(String(b?.created_on || ""))).at(-1)
    : raw;
  const versions = Array.isArray(deployment?.versions) ? deployment.versions : [];
  const live = versions.find((entry) => entry?.percentage === 100)
    || [...versions].sort((a, b) => (b?.percentage || 0) - (a?.percentage || 0))[0];
  const version = live?.version_id;
  if (typeof version !== "string" || !VERSION_ID.test(version)) {
    throw new Error(FAIL);
  }
  return version;
}

const entry = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (entry) {
  const path = process.argv[2];
  if (!path) {
    console.error(FAIL);
    process.exit(1);
  }
  try {
    console.log(currentWorkerVersionId(JSON.parse(readFileSync(path, "utf8"))));
  } catch {
    console.error(FAIL);
    process.exit(1);
  }
}
