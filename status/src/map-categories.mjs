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
  ["analytics", ["zoominfo", "apollo.io", "posthog", "grafana", "sentry", "pagerduty", "datadog", "newrelic", "dynatrace", "amplitude", "honeycomb", "coralogix", "monte-carlo", "montecarlo", "rootly", "googleapis.monitoring"]],
  ["developer", ["googleapis.developerknowledge", "github", "gitlab", "buildkite", "circleci", "postman", "jfrog", "linear", "lovable", "atlassian", "jira", "bitbucket"]],
  ["databases", ["supabase", "planetscale", "mongodb", "redis", "neon", "prisma", "mariadb", "clickhouse", "neo4j", "airbyte", "firestore", "bigtable", "bigtableadmin", "sqladmin", "memorystore", "datastream", "appwrite", "nhost", "influx"]],
  ["cloud", ["googleapis.androidmanagement", "cloudflare", "hostinger", "digitalocean", "railway", "flyio", "hashicorp", "aws", "azure", "googleapis.compute", "googleapis.run", "googleapis.container", "googleapis.composer", "nvidia"]],
  ["ai", ["huggingface", "algolia", "firecrawl", "perplexity", "exa", "openai", "anthropic", "langchain"]],
  ["communication", ["zoom", "slack", "discord", "resend", "twilio", "notion"]],
  ["security", ["clerk", "auth0", "okta", "crowdstrike", "checkmarx", "1password", "snyk", "entra"]],
];

// Normalize punctuation (including underscores) and pad both ends so even
// multi-word hints match whole tokens. Keep registry fields separate.
function normalize(value) {
  return " " + String(value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
}

const vendors = VENDOR_HINTS.map(([id, hints]) => [id, hints.map(normalize)]);

const KEYWORDS = {
  developer: [
    "developer", "developers", "devops", "repository", "repositories", "sdk", "ide", "compiler", "debug", "debugging", "git", "codegen", "openapi", "postman",
    "code", "coding", "software", "programming", "javascript", "python", "cli", "testing", "tests", "automation", "sdlc", "documentation", "webhook", "webhooks",
    "source control", "pull request", "ci/cd", "continuous integration", "open source", "game engine", "code review",
  ],
  databases: [
    "database", "databases", "sql", "postgres", "postgresql", "mysql", "mongodb", "redis", "warehouse", "etl", "dataset", "datasets", "schema",
    "memory", "records", "directory", "directories", "graph", "graphs", "knowledge", "storage", "archive", "statistics", "maps", "geospatial", "weather",
    "vector store", "data lake", "data quality", "data cleaning", "knowledge graph", "public data",
  ],
  cloud: [
    "cloud", "infrastructure", "kubernetes", "compute", "serverless", "cdn", "dns", "vpc", "container", "containers", "deploy", "deployment", "deployments", "hosting", "iaas",
    "network", "networking", "domain", "domains", "proxy", "proxies", "sandbox", "sandboxes", "gpu", "docker", "linux", "runtime", "browser",
    "control plane", "virtual machine",
  ],
  ai: [
    "llm", "llms", "embedding", "embeddings", "search", "crawl", "crawling", "rag", "inference", "generative", "research", "reasoning", "prompts", "prompt", "models",
    "scrape", "scraping", "scraper", "extraction", "discovery", "recommendations", "answers", "prediction", "predictions", "translation",
    "artificial intelligence", "machine learning", "model hub", "web search", "deep research", "natural language",
  ],
  design: [
    "design", "figma", "canvas", "whiteboard", "prototype", "productivity", "document", "documents", "workspace", "notes", "wiki",
    "image", "images", "video", "videos", "audio", "photo", "photos", "music", "media", "animation", "charts", "creative", "render", "rendering", "studio", "graphics",
    "writing", "editing", "editor", "pdf", "markdown", "slides", "spreadsheets", "sheets", "docs", "diagram", "diagrams", "tasks", "projects", "workflow", "workflows", "planning", "scheduling", "planner", "schedules",
    "voice", "speech", "transcription", "content", "art", "assets", "templates", "presentation", "presentations", "website", "websites",
    "ui kit", "project management", "project manager", "game assets",
  ],
  finance: [
    "payment", "payments", "invoice", "invoices", "billing", "commerce", "checkout", "fintech", "banking", "ledger", "subscription", "subscriptions", "payout", "payouts",
    "finance", "financial", "market", "markets", "stock", "stocks", "crypto", "trading", "trade", "investment", "investing", "portfolio", "portfolios", "funds", "prices", "pricing", "price",
    "bank", "accounting", "tax", "revenue", "costs", "earnings", "credit", "cash", "sales", "procurement", "supplier", "suppliers", "inventory", "orders", "buyers", "sellers", "marketplace",
    "shopping", "ecommerce", "retail", "booking", "bookings", "hotels", "insurance", "loans", "wallet", "wallets", "bitcoin", "blockchain", "onchain", "x402", "usdc",
    "market data", "real estate", "sec filings", "cash flow", "price comparison",
  ],
  analytics: [
    "analytics", "monitoring", "observability", "metrics", "tracing", "uptime", "dashboard", "dashboards", "incident", "incidents", "telemetry",
    "analysis", "insights", "reports", "reporting", "tracking", "tracker", "track", "alerts", "stats", "scores", "rankings", "rank", "benchmark", "benchmarks", "forecasting",
    "seo", "visibility", "optimization", "intelligence", "performance", "marketing", "advertising", "ads", "campaigns", "trends", "measurement", "feedback",
    "error tracking", "market research", "brand intelligence",
  ],
  communication: [
    "chat", "email", "emails", "messaging", "messages", "meeting", "meetings", "calendar", "social", "sms", "inbox", "community",
    "collaboration", "conversations", "contacts", "contact", "crm", "leads", "outreach", "phone", "calls", "gmail", "whatsapp", "linkedin", "youtube", "reddit", "instagram", "tiktok",
    "newsletter", "newsletters", "publishing", "posts", "channels", "audience", "forums", "forum", "recruiting", "hiring", "careers",
    "video call", "work together", "team sync", "social media",
  ],
  security: [
    "security", "identity", "authentication", "authorization", "oauth", "sso", "iam", "vulnerability", "vulnerabilities", "compliance", "secret", "secrets", "entra",
    "trust", "safety", "verification", "fraud", "risk", "privacy", "audit", "auditing", "encryption", "cryptographic", "credentials", "permissions", "threats", "threat",
    "cyber", "kyc", "kyb", "kya", "redaction", "malware", "protection", "secure", "signature", "signatures", "verifier", "governance", "regulatory",
    "access control", "zero knowledge",
  ],
};

const rules = Object.entries(KEYWORDS).map(([id, words]) => [
  id, words.map(word => ({ token: normalize(word), weight: word.includes(" ") ? 2 : 1 })),
]);

export function categoryById(id) {
  return CATEGORY_BY_ID.get(id) ?? CATEGORY_BY_ID.get("other");
}

export function classifyServer(server) {
  // The community registry prefix says nothing about the product.
  const name = String(server?.name ?? "").replace(/^io\.github\./i, "");
  const head = normalize(name) + normalize(server?.title);
  for (const [id, hints] of vendors) {
    if (hints.some(hint => head.includes(hint))) return id;
  }

  const description = normalize(server?.description);
  let best = "other";
  let bestScore = 0;
  for (const [id, words] of rules) {
    let score = 0;
    // Prefer product names and specific phrases over incidental mentions.
    for (const { token, weight } of words) {
      if (head.includes(token)) score += 2 * weight;
      else if (description.includes(token)) score += weight;
    }
    if (score > bestScore) {
      best = id;
      bestScore = score;
    }
  }
  // Generic data references should never outweigh a specific domain.
  if (!bestScore && (head + description).includes(" data ")) return "databases";
  return best;
}

export function isMapCategory(id) {
  return CATEGORY_BY_ID.has(id);
}
