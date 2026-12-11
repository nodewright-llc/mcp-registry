// Short-lived read-through cache for registry GET responses, used by the
// Cloudflare Worker (remote/worker.mjs). lib/core.mjs registryFetch calls
// get(key) before a fetch and put(key, text, body) after a successful one; the
// key is the full registry URL, which registryFetch has already checked is on
// https://registry.modelcontextprotocol.io. Only successful (2xx) JSON bodies
// are ever stored. The stdio server and the Node runner do not use this.
//
// Two layers:
// 1. Memory, per isolate: holds the parsed body, so a repeat search in a warm
//    isolate skips both the fetch and JSON.parse (the main CPU cost of a broad
//    search such as "google"). Bounded by entry count and total text size.
// 2. caches.default (Cloudflare's free Cache API), per data center: holds the
//    raw text, so a new isolate in the same location skips the fetch. On
//    *.workers.dev the Cache API has no effect; it starts working once the
//    Worker serves a custom domain (mcp.nodewright.com). Where caches is
//    missing (Node) or throws, this layer is skipped.
//
// Parsed bodies are shared between requests in the same isolate. The tools
// only read them (lib/core.mjs builds new objects for every result).

const DEFAULT_TTL_SECONDS = 300;
const DEFAULT_MAX_ENTRIES = 64;
// Total characters of cached JSON text held in memory (about 8 MB as ASCII).
// Each body is already capped at 1 MB by registryFetch.
const DEFAULT_MAX_MEMORY_CHARS = 8_000_000;
// Marks entries written by this code in caches.default. Bump it if the stored
// format changes, so old entries are not read.
const EDGE_KEY_VERSION = "v1";
const EDGE_KEY_HEADER = "X-NodeWright-Registry-Cache";

function defaultEdgeCache() {
  try {
    return globalThis.caches?.default ?? null;
  } catch {
    return null;
  }
}

function createRegistryCache(options = {}) {
  const ttlMs = (Number.isFinite(options.ttlSeconds) ? options.ttlSeconds : DEFAULT_TTL_SECONDS) * 1000;
  const maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : DEFAULT_MAX_ENTRIES;
  const maxMemoryChars = Number.isFinite(options.maxMemoryChars) ? options.maxMemoryChars : DEFAULT_MAX_MEMORY_CHARS;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const edge = options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache;
  const ttlSeconds = Math.max(1, Math.round(ttlMs / 1000));

  // key -> { body, chars, expires }. Map order is least recently used first.
  const memory = new Map();
  let memoryChars = 0;
  const stats = { memoryHits: 0, edgeHits: 0, misses: 0, puts: 0 };

  function forget(key) {
    const entry = memory.get(key);
    if (!entry) return;
    memory.delete(key);
    memoryChars -= entry.chars;
  }

  function remember(key, text, body) {
    if (text.length > maxMemoryChars) return;
    forget(key);
    memory.set(key, { body, chars: text.length, expires: now() + ttlMs });
    memoryChars += text.length;
    for (const oldest of memory.keys()) {
      if (memory.size <= maxEntries && memoryChars <= maxMemoryChars) break;
      forget(oldest);
    }
  }

  // A GET Request on the registry URL itself, with a version marker in the
  // query so entries from another format or another program never match.
  function edgeKey(key) {
    const url = new URL(key);
    url.searchParams.set("__nodewright_cache", EDGE_KEY_VERSION);
    return new Request(url.href, { method: "GET" });
  }

  async function edgeGet(key) {
    if (!edge) return undefined;
    try {
      const res = await edge.match(edgeKey(key));
      if (!res || !res.ok || res.headers.get(EDGE_KEY_HEADER) !== EDGE_KEY_VERSION) return undefined;
      const text = await res.text();
      const body = JSON.parse(text);
      if (body === null) return undefined;
      remember(key, text, body);
      return body;
    } catch {
      return undefined;
    }
  }

  async function edgePut(key, text) {
    if (!edge) return;
    try {
      await edge.put(
        edgeKey(key),
        new Response(text, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${ttlSeconds}`,
            [EDGE_KEY_HEADER]: EDGE_KEY_VERSION,
          },
        }),
      );
    } catch {
      // Best effort: a failed write only means the next isolate fetches again.
    }
  }

  // The interface registryFetch uses, for one incoming request. waitUntil (the
  // Worker's ctx.waitUntil) keeps the caches.default write alive after the
  // response is sent; without it the write is still started.
  function forRequest(waitUntil) {
    return {
      async get(key) {
        const entry = memory.get(key);
        if (entry) {
          if (entry.expires > now()) {
            memory.delete(key);
            memory.set(key, entry);
            stats.memoryHits++;
            return entry.body;
          }
          forget(key);
        }
        const body = await edgeGet(key);
        if (body !== undefined) {
          stats.edgeHits++;
          return body;
        }
        stats.misses++;
        return undefined;
      },
      put(key, text, body) {
        if (typeof text !== "string" || body === null || body === undefined) return;
        stats.puts++;
        remember(key, text, body);
        const pending = edgePut(key, text);
        if (typeof waitUntil === "function") {
          try {
            waitUntil(pending);
          } catch {
            // No live request context: the write runs on its own.
          }
        }
      },
    };
  }

  return {
    forRequest,
    stats,
    get size() {
      return memory.size;
    },
    get memoryChars() {
      return memoryChars;
    },
    clear() {
      memory.clear();
      memoryChars = 0;
    },
  };
}

export { DEFAULT_TTL_SECONDS, EDGE_KEY_HEADER, EDGE_KEY_VERSION, createRegistryCache };
