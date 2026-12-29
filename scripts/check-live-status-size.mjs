#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
    signal: AbortSignal.timeout(10_000),
  });
  const bytes = (await res.arrayBuffer()).byteLength;
  return { status: res.status, bytes, budget, ok: res.status === 200 && bytes <= budget };
}


const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const budget = Number(process.env.STATUS_LIVE_BUDGET_BYTES ?? DEFAULT_LIVE_BUDGET_BYTES);
  let ok = false;
  let message;
  try {
    const r = await measure(fetch, budget);
    ok = r.ok;
    message = "Live /status: HTTP " + r.status + ", " + r.bytes + " bytes, live budget " + r.budget + " bytes (fixture budget is 35,500 bytes).";
  } catch (error) {
    message = "Live /status: request failed: " + (error instanceof Error ? error.message : String(error));
  }
  console.log(message);
  if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, "result=" + message.replace(/[\r\n]+/g, " ") + "\n", { flag: "a" });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n");
  if (!ok) {
    if (process.env.GITHUB_ACTIONS) console.log("::warning::Live /status size check failed.");
    console.error("Live /status size check failed.");
    process.exitCode = 1;
  } else {
    console.log("Live /status size check passed.");
  }
}
