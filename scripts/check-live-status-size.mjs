#!/usr/bin/env node
// LIVE CHECK, NON-BLOCKING. Measures the live /status page size.
// Sends exactly one GET per run to https://mcp.nodewright.com/status.
// No query string, so it adds no analytics test traffic beyond one page view.
// The fixture budget in test/status-render.test.mjs is 35,500 bytes, but the
// live page lists every tracked server and is larger, so the live budget is
// separate. Override with STATUS_LIVE_BUDGET_BYTES.
// Run: node scripts/check-live-status-size.mjs

export const LIVE_STATUS_URL = "https://mcp.nodewright.com/status";
export const DEFAULT_LIVE_BUDGET_BYTES = 45_000;

export async function measure(fetchImpl = fetch, budget = DEFAULT_LIVE_BUDGET_BYTES) {
  const res = await fetchImpl(LIVE_STATUS_URL, {
    method: "GET",
    headers: { "Accept-Encoding": "identity", "User-Agent": "nodewright-ci-live-status-size" },
    redirect: "manual",
  });
  const bytes = (await res.arrayBuffer()).byteLength;
  return { status: res.status, bytes, budget, ok: res.status === 200 && bytes <= budget };
}

const budget = Number(process.env.STATUS_LIVE_BUDGET_BYTES ?? DEFAULT_LIVE_BUDGET_BYTES);
const r = await measure(fetch, budget);
console.log(`Live /status: HTTP ${r.status}, ${r.bytes} bytes, live budget ${r.budget} bytes (fixture budget is 35,500 bytes).`);
if (!r.ok) {
  console.error("Live /status size check failed.");
  process.exit(1);
}
console.log("Live /status size check passed.");
