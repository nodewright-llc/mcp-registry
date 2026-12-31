import { smitheryMap } from "./smithery-map.mjs";
import { matchSmithery } from "./smithery.mjs";
import { healthFields } from "./status-index.mjs";

export const smitheryTool = {
  name: "replace_smithery_url",
  title: "Replace Smithery links",
  description: "Look up server URLs from the MCP Registry to replace Smithery URLs or MCP config entries. Remove credentials before calling. Use /smithery for private browser-only conversion.",
  annotations: { title: "Replace Smithery links", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: "object",
    properties: {
      urls: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
      config: { type: ["string", "object"] },
    },
  },
};

// loadHealthFor(servers) is core.mjs's status lookup. Only registry names from our map reach it.
export async function replaceSmithery(args, loadHealthFor) {
  if (args.config === undefined && !args.urls?.length) throw new Error("Provide urls or config.");
  const { changes } = matchSmithery(args, smitheryMap);
  const matched = changes.filter(change => change.name);
  if (matched.length) {
    const results = await loadHealthFor(matched.map(({ name, remote_url }) => ({ name, remotes: remote_url ? [{ url: remote_url }] : [] })));
    for (const change of matched) {
      const { health, healthUnavailable } = healthFields(results, change.name);
      change.status = health?.status ?? null;
      if (healthUnavailable) change.healthUnavailable = healthUnavailable;
    }
  }
  return { changes };
}
