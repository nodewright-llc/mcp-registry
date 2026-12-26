// The local MCP scanner job must fail when the Worker was never reached.
// A dead port still writes BASE-01 with status "error".

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process"; // tracelamp:ignore tracelamp/shell-execution
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkReport } from "../.github/check-mcp-scan-reports.mjs";

const checker = new URL("../.github/check-mcp-scan-reports.mjs", import.meta.url);
const errorReport = JSON.parse(
  readFileSync(new URL("./fixtures/mcp-scan-error-report.json", import.meta.url), "utf8"),
);

test("scanner report checker rejects a BASE-01 error report", () => {
  assert.throws(() => checkReport(errorReport, "safe"), /BASE-01 status is error, not pass/);
});

test("scanner report CLI fails the job on an error report", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-scan-"));
  const safe = join(dir, "mcp-scan-safe.json");
  const active = join(dir, "mcp-scan-active.json");
  writeFileSync(safe, JSON.stringify(errorReport));
  writeFileSync(active, JSON.stringify(errorReport));
  const result = spawnSync(process.execPath, [checker.pathname, safe, active], { encoding: "utf8" }); // tracelamp:ignore tracelamp/shell-execution
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /BASE-01 status is error, not pass/);
});

test("scanner report checker accepts BASE-01 pass", () => {
  const findings = checkReport(
    {
      target: "http://127.0.0.1:8787/mcp",
      findings: [{ id: "BASE-01", status: "pass", severity: "info", title: "Initialize" }],
    },
    "safe",
  );
  assert.equal(findings.length, 1);
});
