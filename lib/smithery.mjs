// Self-contained so the Worker can serve the same matcher as browser JS.
// No input fields other than validated reference components enter the report.

const TRANSPORT_SUFFIX = new Set(["mcp", "sse", "http", "message"]);

export function normSlug(slug) {
  return slug.toLowerCase().replaceAll("@", "");
}

// Recognizes https://<slug>.run.tools/... and https://server.smithery.ai/<slug|owner/name|@owner/name>/...
// Returns only the slug and a reference rebuilt from host and slug, so query strings,
// keys and paths from the pasted value are never copied into the report.
export function smitheryRef(value) {
  let u;
  try { u = new URL(value); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  const hasKey = [...u.searchParams.keys()].some(k => /^(api[_-]?)?key$/i.test(k)) || !!u.username;
  const run = /^([a-z0-9-]+)\.run\.tools$/.exec(host);
  if (run) return { slug: run[1], old: `https://${run[1]}.run.tools`, hasKey };
  if (host !== "server.smithery.ai") return null;
  let parts;
  try { parts = u.pathname.split("/").filter(Boolean).map(decodeURIComponent); } catch { return null; }
  if (!parts.length) return null;
  const ok = p => /^@?[\w.-]+$/.test(p);
  if (!ok(parts[0])) return null;
  let slug = parts[0];
  if (parts.length > 1 && ok(parts[1]) && !TRANSPORT_SUFFIX.has(parts[1].toLowerCase())) slug += "/" + parts[1];
  slug = slug.toLowerCase();
  return { slug: normSlug(slug), old: "https://server.smithery.ai/" + slug, hasKey, display: slug };
}

export function matchSmithery({ urls = [], config }, catalog, rewrite = false) {
  const changes = [];
  const edits = new Map();
  const record = value => value && typeof value === "object" && !Array.isArray(value);
  const invalid = () => { throw new Error("JSON error. Use valid JSON without comments or duplicate keys."); };
  let root = config;
  if (typeof config === "string") {
    try { root = JSON.parse(config); } catch { invalid(); }
  }

  function inspect(entry, group, key) {
    const field = typeof entry === "string" ? null : typeof entry?.serverUrl === "string" ? "serverUrl" : "url";
    const url = field ? entry?.[field] : entry;
    let slug, old, hasKey = false;
    if (typeof url === "string") {
      const ref = smitheryRef(url);
      if (!ref) {
        if (!group) changes.push({ old: null, result: "no_match", confidence: "none", why: "Not a Smithery URL." });
        return;
      }
      slug = ref.slug;
      old = ref.old;
      hasKey = ref.hasKey;
    } else {
      const args = entry?.args;
      if (typeof entry?.command !== "string" || !/^(npx|bunx|pnpx)(\.cmd)?$/i.test(entry?.command) || !Array.isArray(args)) return;
      const i = args.findIndex(a => typeof a === "string" && /^@smithery\/cli(?:@[\w.-]+)?$/.test(a));
      if (i < 0) return;
      const runAt = args.indexOf("run", i + 1);
      if (runAt < 0) return;
      const ref = args.slice(runAt + 1).find(a => typeof a === "string" && !a.startsWith("-"));
      slug = typeof ref === "string" && /^@?[\w.-]+(?:\/[\w.-]+)?$/.test(ref) ? normSlug(ref) : "";
      old = "@smithery/cli run " + slug;
      hasKey = args.some(a => typeof a === "string" && /^--(api-?)?key(?:=|$)/i.test(a));
    }
    let viaHyphen = false;
    let row = catalog.find(([aliases]) => aliases.includes(slug));
    if (!row && slug.includes("/")) {
      row = catalog.find(([aliases]) => aliases.includes(slug.replace("/", "-")));
      viaHyphen = !!row;
    }
    if (row && !slug.includes("/") && row[0].some(a => a.includes("/") && a.replace("/", "-") === slug)) viaHyphen = true;
    if (!row) {
      changes.push({ old, result: "no_match", confidence: "none", why: "No verified registry mapping." });
      return;
    }
    const [, name, remote_url, confidence, official] = row;
    const change = { old, name, remote_url, official: official === true ? true : null, status: null,
      result: remote_url ? "matched" : "local_only", confidence: viaHyphen ? "medium" : confidence,
      why: !remote_url ? "Local package only. No registry remote URL." :
        viaHyphen ? "Matched by the owner-name spelling of a verified Smithery slug. Not confirmed on smithery.ai." :
        confidence === "high" ? "The smithery.ai page for this slug lists this vendor URL, which is in the registry." :
        "Smithery slug matched to this registry vendor by name. Not confirmed on smithery.ai." };
    changes.push(change);
    if (!rewrite || !remote_url || !group) return;
    const fixed = field ? { ...entry, [field]: remote_url } : remote_url;
    if (field) {
      delete fixed.command;
      delete fixed.args;
      if (group === "servers" || fixed.type === "stdio" || fixed.type === "sse") fixed.type = "http";
      for (const bag of [fixed, fixed.headers, fixed.env]) {
        if (!record(bag)) continue;
        for (const k of Object.keys(bag)) {
          if (/^(?:x[-_])?smithery[-_](?:api[-_]?)?key$/i.test(k) ||
              (bag === fixed && /^(?:api[_-]?)?key$/i.test(k))) {
            delete bag[k];
            hasKey = true;
          }
        }
      }
    }
    change.keyRemoved = hasKey;
    edits.set(JSON.stringify([group, key]), fixed);
  }

  for (const url of Array.isArray(urls) ? urls : [urls]) inspect(url);
  if (config !== undefined) {
    if (!record(root) || !(record(root.mcpServers) || record(root.servers))) {
      throw new Error("Paste a JSON object with mcpServers or servers.");
    }
    for (const group of ["mcpServers", "servers"]) {
      if (record(root[group])) for (const [key, entry] of Object.entries(root[group])) inspect(entry, group, key);
    }
  }
  if (!rewrite) return { changes };
  if (!edits.size) return { changes, fixed: config };

  // JSON.parse already checked syntax. Locate only the changed value spans,
  // preserving whitespace, escape sequences and number spelling elsewhere.
  const stack = [];
  let fixed = "", offset = 0;
  for (const token of config.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g)) {
    const t = token[0];
    const parent = stack.at(-1);
    if (t === "}" || t === "]") {
      const frame = stack.pop();
      if (frame.edit) replace(frame.start, token.index + 1, frame.edit);
    } else if (t === ",") {
      parent.key = undefined;
    } else if (t !== ":") {
      if (parent?.keys && parent.key === undefined) {
        parent.key = JSON.parse(t);
        if (parent.keys.has(parent.key)) invalid();
        parent.keys.add(parent.key);
        continue;
      }
      const edit = stack.length === 2 && edits.get(JSON.stringify([stack[0].key, parent.key]));
      if (t === "{" || t === "[") stack.push({ start: token.index, keys: t === "{" && new Set(), edit });
      else if (edit) replace(token.index, token.index + t.length, edit);
    }
  }
  function replace(start, end, value) {
    const indent = config.slice(config.lastIndexOf("\n", start) + 1, start).match(/^\s*/)[0];
    const formatted = JSON.stringify(value, null, config.includes("\n") ? 2 : 0);
    fixed += config.slice(offset, start) + formatted.split("\n").join("\n" + indent);
    offset = end;
  }
  return { changes, fixed: fixed + config.slice(offset) };
}
