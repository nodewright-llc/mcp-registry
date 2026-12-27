// Deterministic ecosystem categories for the live status map. Classification
// uses only registry name, title and description (untrusted third-party text).
// No D1 columns and no network calls.

export const MAP_CATEGORIES = [
  { id: "developer", name: "Developer Tools & Code" },
  { id: "databases", name: "Databases & Data" },
  { id: "cloud", name: "Cloud & Infrastructure" },
  { id: "ai", name: "AI & Search" },
  { id: "design", name: "Design & Productivity" },
  { id: "finance", name: "Finance & Commerce" },
  { id: "analytics", name: "Analytics & Monitoring" },
  { id: "communication", name: "Communication & Social" },
  { id: "security", name: "Security & Identity" },
  { id: "other", name: "Other" },
];

export const MAP_CATEGORY_IDS = MAP_CATEGORIES.map((c) => c.id);

const CATEGORY_BY_ID = new Map(MAP_CATEGORIES.map((c) => [c.id, c]));

// Namespace / vendor tokens checked against name + title first. A hit here
// wins over keyword scoring so known products stay in a stable bucket.
const VENDOR_HINTS = [
  ["design", ["figma", "canva", "miro", "autodesk", "cloudinary", "mux", "unity", "sanity", "googleapis.design"]],
  ["finance", ["stripe", "paypal", "shopify", "square", "plaid"]],
  ["analytics", ["posthog", "grafana", "sentry", "pagerduty", "datadog", "newrelic", "dynatrace", "amplitude", "honeycomb", "coralogix", "monte-carlo", "montecarlo", "rootly", "googleapis.monitoring"]],
  ["developer", ["github", "gitlab", "buildkite", "circleci", "postman", "jfrog", "linear", "lovable", "atlassian", "jira", "bitbucket"]],
  ["databases", ["supabase", "planetscale", "mongodb", "redis", "neon", "prisma", "mariadb", "clickhouse", "neo4j", "airbyte", "firestore", "bigtable", "sqladmin", "memorystore", "datastream", "appwrite", "nhost", "influx"]],
  ["cloud", ["cloudflare", "hostinger", "digitalocean", "railway", "flyio", "hashicorp", "aws", "azure", "googleapis.compute", "googleapis.run", "googleapis.container", "googleapis.composer", "nvidia"]],
  ["ai", ["huggingface", "algolia", "firecrawl", "perplexity", "exa", "openai", "anthropic", "langchain"]],
  ["communication", ["zoom", "slack", "discord", "resend", "twilio", "notion"]],
  ["security", ["clerk", "auth0", "okta", "crowdstrike", "checkmarx", "1password", "snyk", "entra"]],
];

const KEYWORDS = {
  developer: [
    "developer",
    "devops",
    "source control",
    "repository",
    "pull request",
    "ci/cd",
    "continuous integration",
    "sdk",
    "ide",
    "compiler",
    "debug",
    "git ",
    "codegen",
    "openapi",
    "postman",
  ],
  databases: [
    "database",
    "sql",
    "postgres",
    "mysql",
    "mongodb",
    "redis",
    "warehouse",
    "etl",
    "dataset",
    "vector store",
    "data lake",
    "schema",
  ],
  cloud: [
    "cloud",
    "infrastructure",
    "kubernetes",
    "compute",
    "serverless",
    "cdn",
    "dns",
    "vpc",
    "container",
    "deploy",
    "hosting",
    "iaas",
  ],
  ai: ["artificial intelligence", "machine learning", "llm", "embedding", "model hub", "search", "crawl", "rag", "inference", "generative"],
  design: ["design", "figma", "canvas", "whiteboard", "prototype", "ui kit", "productivity", "document", "workspace", "notes", "wiki", "project manage"],
  finance: ["payment", "invoice", "billing", "commerce", "checkout", "fintech", "banking", "ledger", "subscription", "payout"],
  analytics: ["analytics", "monitoring", "observability", "metrics", "tracing", "error tracking", "uptime", "dashboard", "incident", "telemetry"],
  communication: ["chat", "email", "messaging", "meeting", "calendar", "social", "sms", "inbox", "video call", "community"],
  security: ["security", "identity", "authentication", "authorization", "oauth", "sso", "iam", "vulnerability", "compliance", "secret", "entra"],
};

function haystack(server) {
  return `${server?.name ?? ""} ${server?.title ?? ""} ${server?.description ?? ""}`.toLowerCase();
}

function nameTitle(server) {
  // Drop the community registry prefix so io.github.* is not treated as GitHub.
  const name = String(server?.name ?? "")
    .toLowerCase()
    .replace(/^io\.github\./, "");
  return `${name} ${server?.title ?? ""}`.toLowerCase();
}

function vendorCategory(server) {
  const head = nameTitle(server);
  for (const [id, tokens] of VENDOR_HINTS) {
    for (const token of tokens) {
      if (head.includes(token)) return id;
    }
  }
  return null;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasKeyword(text, word) {
  if (word.includes(" ") || word.includes("/") || word.endsWith(" ")) return text.includes(word);
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(word)}(?:$|[^a-z0-9])`).test(text);
}

function scoreCategory(text, id) {
  let score = 0;
  for (const word of KEYWORDS[id] ?? []) {
    if (hasKeyword(text, word)) score += word.length >= 8 ? 3 : 2;
  }
  return score;
}

export function categoryById(id) {
  return CATEGORY_BY_ID.get(id) ?? CATEGORY_BY_ID.get("other");
}

export function classifyServer(server) {
  const hinted = vendorCategory(server);
  if (hinted) return hinted;
  const text = haystack(server);
  let best = "other";
  let bestScore = 0;
  for (const { id } of MAP_CATEGORIES) {
    if (id === "other") continue;
    const score = scoreCategory(text, id);
    if (score > bestScore) {
      best = id;
      bestScore = score;
    }
  }
  return bestScore > 0 ? best : "other";
}

export function isMapCategory(id) {
  return CATEGORY_BY_ID.has(id);
}
