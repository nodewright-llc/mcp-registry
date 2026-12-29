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
//
// createSearchResultCache uses the same two layers for finished search_servers
// results (lib/core.mjs searchServers, options.resultCache), so a repeat search
// in any isolate of a location also skips parsing the registry pages.

const DEFAULT_MEMORY_TTL_SECONDS = 300;
const DEFAULT_EDGE_TTL_SECONDS = 300;
const DEFAULT_TTL_SECONDS = DEFAULT_MEMORY_TTL_SECONDS;
const DEFAULT_MAX_ENTRIES = 64;
// Total characters of cached JSON text held in memory (about 8 MB as ASCII).
// Each body is already capped at 1 MB by registryFetch.
const DEFAULT_MAX_MEMORY_CHARS = 8_000_000;
// Marks entries written by this code in caches.default. Bump it if the stored
// format changes, so old entries are not read.
const EDGE_KEY_VERSION = "v1";
const EDGE_KEY_HEADER = "X-NodeWright-Registry-Cache";

// Finished search results are small (a page of at most 100 trimmed servers),
// so the memory layer holds more of them in less space.
const DEFAULT_MAX_RESULT_ENTRIES = 256;
const DEFAULT_MAX_RESULT_MEMORY_CHARS = 4_000_000;
const SEARCH_RESULT_EDGE_PATH = "/__nodewright-cache/search-result";
const SEARCH_RESULT_EDGE_TAG = "search-result-v1";

function defaultEdgeCache() {
  try {
    return globalThis.caches?.default ?? null;
  } catch {
    return null;
  }
}

// The shared two-layer cache. edgeKeyFor(key) gives the GET Request it is
// stored under in caches.default, and edgeTag the value of EDGE_KEY_HEADER that
// marks this kind of entry, so one kind is never read as another.
function createTieredCache(options, { edgeKeyFor, edgeTag, defaultMaxEntries, defaultMaxMemoryChars }) {
  const ttlMs = (Number.isFinite(options.ttlSeconds) ? options.ttlSeconds : DEFAULT_MEMORY_TTL_SECONDS) * 1000;
  const maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : defaultMaxEntries;
  const maxMemoryChars = Number.isFinite(options.maxMemoryChars) ? options.maxMemoryChars : defaultMaxMemoryChars;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const edge = options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache;
  const edgeTtlMs = (Number.isFinite(options.ttlSeconds) ? options.ttlSeconds : DEFAULT_EDGE_TTL_SECONDS) * 1000;
  const ttlSeconds = Math.max(1, Math.round(edgeTtlMs / 1000));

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

  const edgeKey = edgeKeyFor;

  async function edgeGet(key) {
    if (!edge) return undefined;
    try {
      const res = await edge.match(edgeKey(key));
      if (!res || !res.ok || res.headers.get(EDGE_KEY_HEADER) !== edgeTag) return undefined;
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
            [EDGE_KEY_HEADER]: edgeTag,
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

// Registry GET responses. The key is the registry URL registryFetch has
// checked. In caches.default it is stored under that URL with a version marker
// in the query, so entries from another format or another program never match.
function createRegistryCache(options = {}) {
  return createTieredCache(options, {
    edgeKeyFor(key) {
      const url = new URL(key);
      url.searchParams.set("__nodewright_cache", EDGE_KEY_VERSION);
      return new Request(url.href, { method: "GET" });
    },
    edgeTag: EDGE_KEY_VERSION,
    defaultMaxEntries: DEFAULT_MAX_ENTRIES,
    defaultMaxMemoryChars: DEFAULT_MAX_MEMORY_CHARS,
  });
}

// Finished search_servers results, so a repeat search skips both the registry
// fetches and parsing their pages (a few hundred KB of JSON for "google"); a
// result is a few KB. The key comes from lib/core.mjs searchResultKey: the
// normalized arguments plus a version marker. In caches.default it is stored
// under a path of its own on the registry origin, which the registry never
// serves and registryFetch never requests, tagged SEARCH_RESULT_EDGE_TAG.
function createSearchResultCache(options = {}) {
  return createTieredCache(options, {
    edgeKeyFor(key) {
      const url = new URL(SEARCH_RESULT_EDGE_PATH, "https://registry.modelcontextprotocol.io");
      url.searchParams.set("k", key);
      return new Request(url.href, { method: "GET" });
    },
    edgeTag: SEARCH_RESULT_EDGE_TAG,
    defaultMaxEntries: DEFAULT_MAX_RESULT_ENTRIES,
    defaultMaxMemoryChars: DEFAULT_MAX_RESULT_MEMORY_CHARS,
  });
}

export {
  DEFAULT_EDGE_TTL_SECONDS,
  DEFAULT_MAX_RESULT_ENTRIES,
  DEFAULT_MEMORY_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
  EDGE_KEY_HEADER,
  EDGE_KEY_VERSION,
  SEARCH_RESULT_EDGE_PATH,
  SEARCH_RESULT_EDGE_TAG,
  createRegistryCache,
  createSearchResultCache,
};
