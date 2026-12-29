// Read-only WebMCP tools for the home page and the status overview.
// Chrome's origin trial and Edge expose document.modelContext. The newer draft
// exposes window.toolManager. Other browsers do nothing.
// A string keeps Worker bundling from injecting helpers into the browser script.
const WEBMCP_JS = `(function webmcpClient() {
  const legacy = typeof document !== "undefined" ? document.modelContext : undefined;
  const modern = typeof window !== "undefined" ? window.toolManager : undefined;
  const hasLegacy = legacy && typeof legacy.registerTool === "function";
  const hasModern = modern && typeof modern.registerTool === "function";
  if (!hasLegacy && !hasModern) return;

  const signalOf = (options) => (options && options.signal) || undefined;

  async function request(path, init, options) {
    const response = await fetch(path, {
      ...init,
      credentials: "omit",
      signal: signalOf(options),
    });
    if (response.status === 429) {
      const after = response.headers.get("Retry-After");
      throw new Error("Rate limited. Try again" + (after ? " in " + after + " seconds." : " later."));
    }
    return response;
  }

  async function callMcp(name, args, options) {
    if (name !== "search_servers" && name !== "get_server") throw new Error("Unsupported tool.");
    const response = await request("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }, options);
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("The registry returned an unreadable response (HTTP " + response.status + "). Try again later.");
    }
    if (data && data.error) throw new Error(data.error.message || "The registry returned an error.");
    if (!response.ok) throw new Error("The registry returned HTTP " + response.status + ". Try again later.");
    const result = data && data.result;
    const text = result && Array.isArray(result.content)
      ? result.content.filter((c) => c && c.type === "text").map((c) => c.text).join("\\n")
      : "";
    if (result && result.isError) throw new Error(text || "The registry could not complete this read.");
    if (!text) throw new Error("The registry returned no result. Try again later.");
    return text;
  }

  function slugify(name) {
    const text = name.trim().toLowerCase();
    const slash = text.indexOf("/");
    const clean = (part) => part.replace(/[^a-z0-9-]/g, "-");
    const raw = slash === -1 ? clean(text) : clean(text.slice(0, slash)) + "--" + clean(text.slice(slash + 1));
    return raw.replace(/^-+|-+$/g, "").slice(0, 200).replace(/-+$/, "") || "server";
  }

  async function getJson(path, options) {
    const response = await request(path, { method: "GET", headers: { Accept: "application/json" } }, options);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("The status service returned HTTP " + response.status + ". Try again later.");
    return response.json();
  }

  async function getStatus(name, options) {
    // Match status/src/slug.mjs isValidSlug: collision suffixes can make a slug up to 204 characters.
    const directSlug = name.length <= 204 && /^[a-z0-9][a-z0-9-]*$/.test(name);
    const slug = directSlug ? name : slugify(name);
    const reserved = new Set(["summary", "map", "provenance"]);
    let data = reserved.has(slug) ? null : await getJson("/status/api/" + encodeURIComponent(slug) + ".json", options);
    if (data && (directSlug || data.name === name)) return JSON.stringify(data);

    // Two registry names can produce the same slug; later ones get a suffix.
    // Also look across the public summary when the derived slug does not match.
    if (!directSlug) {
      let page = 1;
      let pages = 0;
      while (page && pages < 10) {
        const summary = await getJson("/status/api/summary.json?limit=1000&page=" + page, options);
        pages += 1;
        if (!summary) break;
        const match = (summary.servers || []).find((s) => s.name === name);
        if (match && /^[a-z0-9][a-z0-9-]*$/.test(match.slug)) {
          data = await getJson("/status/api/" + encodeURIComponent(match.slug) + ".json", options);
          if (data && data.name === name) return JSON.stringify(data);
          break;
        }
        page = summary.nextPage;
      }
    }
    throw new Error("No public status found for " + name + ". Use search_servers to find the exact server name. This does not mean the server is down.");
  }

  const nameSchema = {
    type: "string",
    minLength: 1,
    maxLength: 300,
    description: "Exact registry name returned by search_servers, for example io.github.user/server.",
  };

  const tools = [
    {
      name: "search_servers",
      title: "Search MCP servers",
      description: "Search the public MCP Registry for servers by name. Use the returned exact name with get_server_status or get_server_details.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 3, maxLength: 100, description: "Part of a server or company name, 3 to 100 characters. Omit to browse latest servers." },
          limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum results, 1 to 20. Defaults to 10." },
          cursor: { type: "string", maxLength: 2000, description: "nextCursor from a previous search." },
        },
        additionalProperties: false,
      },
      run(input, options) {
        const args = {};
        if (input.query !== undefined) {
          const query = input.query.trim();
          if (query.length < 3 || query.length > 100) throw new Error("query must be 3 to 100 characters after trimming.");
          args.query = query;
        }
        args.limit = input.limit === undefined ? 10 : input.limit;
        if (input.cursor !== undefined) args.cursor = input.cursor;
        return callMcp("search_servers", args, options);
      },
    },
    {
      name: "get_server_status",
      title: "Get MCP server status",
      description: "Read the latest recorded status of one MCP server from the NodeWright status board. Status comes from automated checks and may be wrong. Does not start a new live check.",
      inputSchema: {
        type: "object",
        properties: {
          name: { ...nameSchema, description: nameSchema.description + " A status page slug is also accepted." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      run(input, options) {
        return getStatus(input.name.trim(), options);
      },
    },
    {
      name: "get_server_details",
      title: "Get MCP server details",
      description: "Read the public MCP Registry details for one server: description, version, packages, remote endpoints, and repository.",
      inputSchema: {
        type: "object",
        properties: {
          name: nameSchema,
          version: { type: "string", minLength: 1, maxLength: 200, description: "Version to fetch. Defaults to latest." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      run(input, options) {
        const args = { name: input.name.trim() };
        if (input.version !== undefined) args.version = input.version;
        return callMcp("get_server", args, options);
      },
    },
  ];

  function validate(schema, raw) {
    let input = raw === undefined || raw === null ? {} : raw;
    if (typeof input === "string") {
      try { input = JSON.parse(input); } catch { throw new Error("Input must be an object."); }
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Input must be an object.");
    for (const key of Object.keys(input)) {
      if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) throw new Error("Unknown input: " + key + ".");
    }
    for (const key of schema.required || []) {
      if (typeof input[key] !== "string" || !input[key].trim()) throw new Error(key + " is required. Use search_servers to find the exact server name.");
    }
    for (const [key, rule] of Object.entries(schema.properties)) {
      const value = input[key];
      if (value === undefined) continue;
      if (rule.type === "string") {
        if (typeof value !== "string") throw new Error(key + " must be a string.");
        if ((rule.minLength && value.length < rule.minLength) || (rule.maxLength && value.length > rule.maxLength)) {
          throw new Error(key + " has an invalid length.");
        }
      } else if (rule.type === "integer") {
        if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) {
          throw new Error(key + " must be a whole number from " + rule.minimum + " to " + rule.maximum + ".");
        }
      }
    }
    return input;
  }

  const registrations = [];
  for (const tool of tools) {
    const execute = async (input, options) => tool.run(validate(tool.inputSchema, input), options);
    if (hasLegacy) {
      registrations.push(Promise.resolve().then(() => legacy.registerTool({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false },
        execute,
      })));
    }
    if (hasModern) {
      registrations.push(Promise.resolve().then(() => modern.registerTool({
        name: tool.name,
        naturalLanguageProperties: {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: { type: "string" },
          annotations: { effectHint: "none", outputTrustHint: "untrusted", audienceHint: "user" },
        },
        execute,
      })));
    }
  }
  Promise.allSettled(registrations);
})();
`;

// Chrome WebMCP origin trial token for https://mcp.nodewright.com only. Expires May 24, 2027.
// Public by design: Chrome reads it from the responses for the home page and /status.
const WEBMCP_ORIGIN_TRIAL = "AglnsgKfA6gRSpMTsYYLVZuhathQcL5sjEkRFS/8xn/7gx7FwhNr1uUI39ZjcOzpaftsnkOzq6YQudyaUDx7qQwAAABSeyJvcmlnaW4iOiJodHRwczovL21jcC5ub2Rld3JpZ2h0LmNvbTo0NDMiLCJmZWF0dXJlIjoiV2ViTUNQIiwiZXhwaXJ5IjoxODExMjAzMjAwfQ==";

function webmcpResponse(method) {
  const allowed = method === "GET" || method === "HEAD";
  return new Response(allowed && method !== "HEAD" ? WEBMCP_JS : null, {
    status: allowed ? 200 : 405,
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      ...(allowed ? {} : { Allow: "GET, HEAD" }),
    },
  });
}

export { WEBMCP_JS, WEBMCP_ORIGIN_TRIAL, webmcpResponse };
