// Finds Smithery references and maps them to server URLs from the MCP Registry.
// matchSmithery is one self-contained function so the Worker can serve its source
// as browser JS (remote/smithery-client.mjs). Keep every helper inside it.
//
// Only validated slugs are copied into the report. Keys, query strings, paths and
// flag values from the pasted text never are.
//
// catalog rows: [{ alias: evidence }, registry name, remote url, official].
// See lib/smithery-map.mjs for what each evidence value means.
export function matchSmithery({ urls = [], config }, catalog, rewrite = false) {
  const changes = [];
  const edits = new Map();
  const record = value => value && typeof value === "object" && !Array.isArray(value);
  // userMessage marks text that is safe to show: it never contains pasted text.
  const fail = message => { throw Object.assign(new Error(message), { userMessage: message }); };

  const WHY = {
    page: "The smithery.ai page for this slug lists this vendor URL, which is in the registry.",
    name: "Smithery slug matched to this registry vendor by name. Not confirmed on smithery.ai.",
    differs: "The smithery.ai page for this slug lists a different URL for this vendor. Check the new URL before connecting.",
    hyphen: "Matched by a guessed owner-name spelling of a Smithery slug. Not confirmed on smithery.ai.",
  };

  // One owner or name part. Values shaped like API keys are never slugs.
  const isPart = part => /^[\w-]{1,64}$/.test(part) && !/^(?:sk|pk)[_-]|^[\da-f-]{32,}$|^\w{32,}$/i.test(part);
  const isSlug = slug => {
    const parts = slug.replace(/^@/, "").split("/");
    return parts.length <= 2 && parts.every(isPart);
  };
  const isKeyFlag = arg => typeof arg === "string" && /^(?:-k(?!eep(?:=|$))|--(?:api-?)?key(?:=|$))/i.test(arg);
  const flagTakesNext = flag => /^(?:-k|--[\w-]+)$/i.test(flag);

  // https://<slug>.run.tools/... or https://server.smithery.ai/<slug | owner/name | @owner/name>/...
  // Returns the possible slugs, best first, or null when this is not a Smithery URL.
  function urlRef(value) {
    let u;
    try { u = new URL(value); } catch { return null; }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const host = u.hostname.toLowerCase();
    const hasKey = !!(u.username || u.password) ||
      [...u.searchParams.keys()].some(k => /^(?:(?:smithery[_-]?)?(?:api[_-]?)?key|config|profile|(?:access[_-]?)?token)$/i.test(k));
    const run = /^([a-z0-9-]+)\.run\.tools$/.exec(host);
    if (run) {
      return isPart(run[1])
        ? { slugs: [run[1]], host: true, old: "https://" + run[1] + ".run.tools", hasKey }
        : { slugs: [], old: "https://run.tools", hasKey };
    }
    if (host !== "server.smithery.ai") return null;
    const unread = { slugs: [], old: "https://server.smithery.ai", hasKey };
    let parts;
    try { parts = u.pathname.split("/").filter(Boolean).map(decodeURIComponent); } catch { return unread; }
    if (!parts.length) return unread;
    const [first, second] = parts.map(part => part.toLowerCase());
    if (!isSlug(first) || first.includes("/")) return unread;
    if (second === undefined) return { slugs: [first.replace("@", "")], old: "https://server.smithery.ai/" + first, hasKey };
    if (!isPart(second)) return unread;
    const full = first + "/" + second;
    const slugs = [full.replace("@", "")];
    // <slug>/mcp is a bare slug plus its transport path. @owner/mcp is always a full name.
    const transport = parts.length === 2 && !first.startsWith("@") && ["mcp", "sse", "http", "message"].includes(second);
    if (transport) slugs.push(first);
    return { slugs, old: "https://server.smithery.ai/" + full, hasKey };
  }

  // npx @smithery/cli run [flags] <slug> [flags]. Returns null when this is not such a command.
  function cliRef(entry) {
    const args = entry?.args;
    if (typeof entry?.command !== "string" || !/^(npx|bunx|pnpx)(\.cmd)?$/i.test(entry.command) || !Array.isArray(args)) return null;
    const smithery = value => typeof value === "string" && /^@smithery\/cli(?:@[\w.-]+)?$/.test(value);
    let explicit = false;
    let cli = 0;
    for (; cli < args.length; cli++) {
      const arg = args[cli];
      if (arg === "-y" || arg === "--yes") continue;
      if (typeof arg !== "string") return null;
      if (!arg.startsWith("-")) break;
      if (arg === "-p" || arg === "--package") {
        if (!smithery(args[++cli])) return null;
      } else if (!arg.startsWith("--package=") || !smithery(arg.slice("--package=".length))) return null;
      explicit = true;
    }
    // With --package, npx runs the named executable without inferring it from the package.
    if (explicit ? args[cli] !== "smithery" : !smithery(args[cli])) return null;
    if (!args.includes("run", cli + 1)) return null;
    const ref = {
      slugs: [], cli, old: "@smithery/cli run",
      hasKey: args.slice(cli + 1).some(a => isKeyFlag(a) || (typeof a === "string" && /^--(?:config|profile)(?:=|$)/.test(a))),
    };
    let ran = false;
    for (let i = cli + 1; i < args.length; i++) {
      const arg = args[i];
      if (typeof arg !== "string") return ref;
      if (/^(?:-k|--(?:key|config|profile|client))$/.test(arg)) { i++; continue; }
      if ((arg.startsWith("-k") && isKeyFlag(arg)) || /^--(?:key|config|profile|client)=/.test(arg)) continue;
      // An unknown flag may take a value, so what follows it cannot be trusted as the slug.
      if (arg.startsWith("-")) return ref;
      if (!ran) {
        if (arg !== "run") return ref;
        ran = true;
        continue;
      }
      if (!isSlug(arg)) return ref;
      const slug = arg.toLowerCase();
      ref.slugs = [slug.replace("@", "")];
      ref.old += " " + slug;
      return ref;
    }
    return ref;
  }

  function lookup({ slugs, host }) {
    for (const slug of slugs) {
      const row = catalog.find(([aliases]) => Object.hasOwn(aliases, slug));
      if (row) return { row, evidence: row[0][slug] };
    }
    if (!host) return null;
    // A host name cannot contain "/", so owner/name may be spelled owner-name there.
    // Only slugs that have a smithery.ai page count. Two guesses in a row would be too weak.
    const row = catalog.find(([aliases]) => Object.entries(aliases).some(([alias, evidence]) =>
      evidence !== "name" && alias.includes("/") && alias.replace("/", "-") === slugs[0]));
    return row ? { row, evidence: "hyphen" } : null;
  }

  // Deletes matching names from a copy of an object and drops it when that empties it.
  function strip(target, field, matches) {
    if (!record(target[field])) return false;
    const names = Object.keys(target[field]).filter(name => matches(name, target[field][name]));
    if (!names.length) return false;
    target[field] = { ...target[field] };
    for (const name of names) delete target[field][name];
    if (!Object.keys(target[field]).length) delete target[field];
    return true;
  }
  const isSmitheryKey = name => /smithery.*(?:key|token|secret|auth)/i.test(name);
  const isApiKey = name => /^(?:x[-_])?(?:api[-_]?)?key$/i.test(name);
  const isCredential = (name, value) =>
    /authorization|api[-_]?key|access[-_]?key|secret|cookie|password|credential|(?:^|[-_])(?:key|token|auth)$/i.test(name) ||
    (typeof value === "string" && /^\s*(?:bearer|basic)\s/i.test(value));

  // Removes keys that only Smithery used: its own names, and a bare key field on the entry.
  function stripSmitheryKeys(copy) {
    let removed = false;
    for (const name of Object.keys(copy)) {
      if (!record(copy[name]) && (isSmitheryKey(name) || /^(?:api[_-]?)?key$/i.test(name))) {
        delete copy[name];
        removed = true;
      }
    }
    for (const field of ["headers", "env"]) if (strip(copy, field, isSmitheryKey)) removed = true;
    return removed;
  }

  // An entry with no replacement keeps everything except its Smithery keys.
  function cleanUnmatched(entry, ref) {
    if (!record(entry)) return null;
    const copy = { ...entry };
    let removed = stripSmitheryKeys(copy);
    if (ref.cli === undefined) {
      // These headers went to a Smithery host, so the key in them was the Smithery key.
      if (strip(copy, "headers", name => isApiKey(name) || /^(?:proxy-)?authorization$/i.test(name))) removed = true;
    } else {
      const args = [];
      for (let i = 0; i < entry.args.length; i++) {
        if (i > ref.cli && isKeyFlag(entry.args[i])) {
          if (flagTakesNext(entry.args[i])) i++;
          removed = true;
        } else args.push(entry.args[i]);
      }
      copy.args = args;
    }
    return removed ? copy : null;
  }

  function inspect(entry, group, key) {
    const field = typeof entry === "string" ? null : typeof entry?.serverUrl === "string" ? "serverUrl" : "url";
    const url = field ? entry?.[field] : entry;
    const ref = typeof url === "string" ? urlRef(url) : cliRef(entry);
    if (!ref) {
      if (!group && typeof url === "string") changes.push({ old: null, result: "no_match", confidence: "none", why: "Not a Smithery URL." });
      return;
    }
    const { old } = ref;
    const found = lookup(ref);
    let change;
    if (!found) {
      change = { old, result: "no_match", confidence: "none",
        why: ref.slugs.length ? "No matching server in our list." : "Could not read a Smithery server name here." };
    } else {
      const [, name, remote_url, official] = found.row;
      change = { old, name, remote_url, official: official === true ? true : null, status: null,
        result: remote_url ? "matched" : "local_only", confidence: found.evidence === "page" ? "high" : "medium",
        why: remote_url ? WHY[found.evidence] : "Local package only. No registry remote URL." };
    }
    changes.push(change);
    if (!rewrite || !group) return;
    if (!change.remote_url) {
      const cleaned = cleanUnmatched(entry, ref);
      if (cleaned) {
        change.keyRemoved = true;
        edits.set(JSON.stringify([group, key]), cleaned);
      }
      return;
    }
    const fixed = field ? { ...entry, [field]: change.remote_url } : change.remote_url;
    change.keyRemoved = ref.hasKey;
    if (field) {
      delete fixed.command;
      delete fixed.args;
      if (group === "servers" || fixed.type === "stdio" || fixed.type === "sse") fixed.type = "http";
      if (stripSmitheryKeys(fixed)) change.keyRemoved = true;
      // The old credentials must not be sent to a different host.
      change.headersRemoved = strip(fixed, "headers", isCredential);
    }
    edits.set(JSON.stringify([group, key]), fixed);
  }

  // Walks JSON text that JSON.parse already accepted. Fails on duplicate keys, which
  // JSON.parse silently drops, and replaces only the edited value spans, preserving
  // whitespace, escape sequences and number spelling elsewhere.
  function walk(text) {
    const stack = [];
    let out = "", offset = 0;
    const replace = (start, end, value) => {
      const indent = text.slice(text.lastIndexOf("\n", start) + 1, start).match(/^\s*/)[0];
      const formatted = JSON.stringify(value, null, text.includes("\n") ? 2 : 0);
      out += text.slice(offset, start) + formatted.split("\n").join("\n" + indent);
      offset = end;
    };
    for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g)) {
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
          if (parent.keys.has(parent.key)) {
            const line = text.slice(0, token.index).split("\n").length;
            fail("The JSON has duplicate keys. The repeated key is on line " + line + ". Rename or remove it and try again.");
          }
          parent.keys.add(parent.key);
          continue;
        }
        const edit = stack.length === 2 && edits.get(JSON.stringify([stack[0].key, parent.key]));
        if (t === "{" || t === "[") stack.push({ start: token.index, keys: t === "{" && new Set(), edit });
        else if (edit) replace(token.index, token.index + t.length, edit);
      }
    }
    return out + text.slice(offset);
  }

  let root = config;
  if (typeof config === "string") {
    try { root = JSON.parse(config); } catch { fail("JSON error. Remove comments and trailing commas and try again."); }
    walk(config);
  }
  for (const url of Array.isArray(urls) ? urls : [urls]) inspect(url);
  if (config !== undefined) {
    if (!record(root) || !(record(root.mcpServers) || record(root.servers))) {
      fail("Paste a JSON object with mcpServers or servers.");
    }
    for (const group of ["mcpServers", "servers"]) {
      if (record(root[group])) for (const [key, entry] of Object.entries(root[group])) inspect(entry, group, key);
    }
  }
  if (!rewrite) return { changes };
  return { changes, fixed: edits.size ? walk(config) : config };
}
