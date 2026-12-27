// Plain string templates (no framework, no markdown at request time). Every
// value that reaches HTML goes through esc() or attr(); JSON-LD goes through
// jsonLd(), which also escapes "<" so registry text can't close the <script>.

import { communityInstall } from "../../remote/community-install.mjs";
import { ABOUT_URL, GLAMA_URL, OG_IMAGE, ORIGIN, REPO_URL } from "./config.mjs";

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };

export function esc(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c]);
}

// For attribute values; also drops control characters.
export function attr(value) {
  return esc(String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, ""));
}

// Only these URL schemes are ever written into href.
export function safeHref(url) {
  const text = String(url ?? "");
  if (/^(https:\/\/|\/(?!\/)|cursor:\/\/|vscode:mcp\/|mailto:)/i.test(text)) return attr(text);
  return "#";
}

// Built with RegExp so the source file holds no raw U+2028/U+2029.
const LINE_SEPARATOR = new RegExp("\u2028", "g");
const PARAGRAPH_SEPARATOR = new RegExp("\u2029", "g");

export function jsonLd(data) {
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(LINE_SEPARATOR, "\\u2028")
    .replace(PARAGRAPH_SEPARATOR, "\\u2029");
  return `<script type="application/ld+json">${json}</script>`;
}

export function relativeTime(iso, nowMs) {
  if (!iso) return "never";
  const ms = nowMs - Date.parse(iso);
  if (!Number.isFinite(ms)) return "never";
  if (ms < 60_000) return "just now";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function pct(ok, total) {
  if (!total) return "n/a";
  const v = (100 * ok) / total;
  return `${v >= 99.95 || v === 0 ? v.toFixed(0) : v.toFixed(1)}%`;
}

const CSS = `body{font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:60rem;margin:0 auto;padding:1rem;color:#1a1a1a;background:#fff}
a{color:#0b57d0}h1{font-size:1.6rem;margin:.5rem 0}h2{font-size:1.2rem;margin-top:2rem}
table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #e3e3e3;vertical-align:top}
code{font:.85rem ui-monospace,Menlo,Consolas,monospace;background:#f4f4f4;padding:.1rem .3rem;border-radius:3px;word-break:break-all}
pre{background:#f4f4f4;padding:.6rem;overflow-x:auto;font-size:.8rem}
footer{margin-top:3rem;border-top:1px solid #ddd;padding-top:1rem;font-size:.8rem;color:#555}
.view-tabs{display:flex;align-items:center;gap:20px;border-bottom:1px solid var(--line)}
.view-tabs a{background:none;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--soft);padding:6px 0 8px;margin-bottom:-1px;font-size:13px;text-decoration:none}
.view-tabs a[aria-current]{color:#eef3fa;border-bottom-color:var(--mint)}
.view-tabs a:hover{background:none;color:#eef3fa}
`;

const LEGACY_CSS = `.box{border:1px solid #d6d6d6;border-radius:8px;padding:.8rem 1rem;margin:1.2rem 0}
.btn{display:inline-block;margin:.2rem .4rem .2rem 0;padding:.35rem .8rem;border-radius:6px;background:#0b57d0;color:#fff;text-decoration:none;font-size:.9rem}
.muted{color:#555;font-size:.9rem}.tiles{display:flex;flex-wrap:wrap;gap:.6rem}.tile{border:1px solid #ddd;border-radius:8px;padding:.5rem .9rem;min-width:7rem}
.tile b{display:block;font-size:1.4rem}nav.crumbs{font-size:.9rem}
@media (prefers-color-scheme:dark){body{background:#121212;color:#e8e8e8}a{color:#8ab4f8}code,pre{background:#222}th,td{border-color:#333}.box,.tile{border-color:#333}.muted,footer{color:#aaa}}
.s{display:inline-block;padding:.05rem .5rem;border-radius:1rem;font-size:.85rem;font-weight:600}
.s-up{background:#e3f6e8;color:#0d5c24}.s-degraded{background:#fff4d6;color:#6b4b00}.s-down{background:#fde5e5;color:#8a1c1c}.s-unknown,.s-blocked{background:#eee;color:#444}`;

export const DISCLAIMER = [
  "Status reflects automated checks from Cloudflare's network and may be wrong.",
  "This is not an official MCP project.",
  "The MCP Registry is a preview service with no SLA.",
];

// head: { title, description, canonical (path), indexable, jsonLd: [], bodyClass, extraCss, inlineInstall }
export function communityInstallStrip(details = "") {
  const links = communityInstall();
  const commands = `<p style="margin:.4rem 0"><a class="btn" href="${safeHref(links.cursor)}">Add to Cursor</a><a class="btn" href="${safeHref(links.vscode)}">Install in VS Code</a></p>
<p class="muted" style="margin:.2rem 0">Claude Code: <code>${esc(links.claudeCode)}</code></p>
<p class="muted" style="margin:0 0 .2rem">Config: <code>${esc(links.json)}</code></p>`;
  if (details) {
    return `<nav aria-label="Install NodeWright"><details id="install"><summary>Install NodeWright</summary>
${commands}
${details}
</details></nav>`;
  }
  return `<nav class="box" aria-label="Install NodeWright">
<p style="margin:.2rem 0 0"><strong>Install NodeWright</strong></p>
${commands}
</nav>`;
}

export function layout(head, body) {
  const robots = head.indexable ? "index,follow" : "noindex,follow";
  const canonical = `${ORIGIN}${head.canonical}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(head.title)}</title>
<meta name="description" content="${attr(head.description)}">
<meta name="robots" content="${robots}">
<link rel="canonical" href="${attr(canonical)}">
<meta property="og:title" content="${attr(head.title)}">
<meta property="og:description" content="${attr(head.description)}">
<meta property="og:url" content="${attr(canonical)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="NodeWright">
<meta property="og:image" content="${attr(OG_IMAGE)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${attr(head.title)}">
<meta name="twitter:description" content="${attr(head.description)}">
<meta name="twitter:image" content="${attr(OG_IMAGE)}">
<style>${CSS}${head.bodyClass === "overview" ? "" : LEGACY_CSS}</style>
${head.extraCss ? `<style>${head.extraCss}</style>` : ""}
${(head.jsonLd ?? []).map(jsonLd).join("\n")}
</head>
<body${head.bodyClass ? ` class="${attr(head.bodyClass)}"` : ""}>
${head.inlineInstall ? "" : communityInstallStrip()}
${body}
<footer>
<p>${DISCLAIMER.map(esc).join(" ")}</p>
<p>Run by NodeWright LLC. No paid placement or paid ranking, ever. Registry text is publisher-supplied and shown as-is (escaped). <a href="${attr(ABOUT_URL)}">Methodology and opt-out</a> · <a href="/status/corrections">Correction log</a> · <a href="/status/feeds/changes.json">Tool-change JSON</a> · <a href="/status/feeds/changes.atom">Atom</a> · <a href="/status/feeds/changes.rss">RSS</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/support">Support</a> · <a href="/status">All status</a> · <a href="${attr(REPO_URL)}" rel="noopener">Source</a> · <a href="${attr(GLAMA_URL)}" rel="noopener">Glama</a></p>
</footer>
</body>
</html>`;
}

export function stateBadge(state, label) {
  const s = ["up", "degraded", "down", "unknown", "blocked"].includes(state) ? state : "unknown";
  return `<span class="s s-${s}">${esc(label)}</span>`;
}

// Inline SVG sparkline of daily uptime (0-100%), one bar per day.
export function sparkline(days) {
  if (!days.length) return "";
  const w = 4;
  const h = 24;
  const bars = days
    .map((d, i) => {
      const ratio = d.checks ? d.ok / d.checks : 0;
      const bh = Math.max(1, Math.round(ratio * h));
      const color = ratio >= 0.99 ? "#2e9b4f" : ratio >= 0.9 ? "#d9a400" : "#c83737";
      return `<rect x="${i * (w + 1)}" y="${h - bh}" width="${w}" height="${bh}" fill="${color}"><title>${esc(d.day)}: ${esc(pct(d.ok, d.checks))}</title></rect>`;
    })
    .join("");
  return `<svg role="img" aria-label="Daily uptime, last ${days.length} days" width="${days.length * (w + 1)}" height="${h}" viewBox="0 0 ${days.length * (w + 1)} ${h}">${bars}</svg>`;
}
