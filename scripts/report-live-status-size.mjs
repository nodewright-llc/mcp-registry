#!/usr/bin/env node
// Opens one issue when the live /status size check fails, or updates the
// existing open issue. Uses the workflow's GITHUB_TOKEN.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ISSUE_TITLE = "Live /status size check failed";

export async function reportFailure({ repo, token, message, runUrl, api = "https://api.github.com", fetchImpl = fetch }) {
  if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required to report the failure.");
  async function call(method, path, body) {
    const res = await fetchImpl(api + "/repos/" + repo + path, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "User-Agent": "nodewright-ci-live-status-size",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error("GitHub issue request " + method + " failed with HTTP " + res.status);
    return res.json();
  }
  let existing;
  for (let page = 1; ; page++) {
    const issues = await call("GET", "/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100&page=" + page);
    existing = issues.find((i) => !i.pull_request && i.title === ISSUE_TITLE && i.user?.login === "github-actions[bot]");
    if (existing || issues.length < 100) break;
  }
  const body = "The non-blocking live /status size check failed.\n\n" + message + "\n\nRun: " + runUrl + "\n\nClose this issue after the live page is back within its budget.";
  if (existing) {
    await call("PATCH", "/issues/" + existing.number, { body });
    return { action: "updated", number: existing.number };
  }
  const created = await call("POST", "/issues", { title: ISSUE_TITLE, body });
  return { action: "created", number: created.number };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repo = process.env.GITHUB_REPOSITORY;
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  const result = await reportFailure({
    repo,
    token: process.env.GITHUB_TOKEN,
    message: process.env.LIVE_RESULT || "The live status size job failed before reporting a result.",
    runUrl: server + "/" + repo + "/actions/runs/" + (process.env.GITHUB_RUN_ID || ""),
  });
  console.log("Live /status failure issue " + result.action + ": #" + result.number);
}
