// Shift-left regression: mcp_config.json is part of mcp-lock's default config scan.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverFromConfigs, DEFAULT_CONFIG_PATHS } from "../mcp-lock/src/discover.mjs";

test("default scan finds remote servers in mcp_config.json", () => {
  assert.ok(DEFAULT_CONFIG_PATHS.includes("mcp_config.json"));
  const dir = mkdtempSync(join(tmpdir(), "mcp-lock-mcp-config-"));
  try {
    writeFileSync(join(dir, "mcp_config.json"), JSON.stringify({ mcpServers: { nodewright: { url: "https://mcp.example.com/mcp" } } }));
    const result = discoverFromConfigs({ cwd: dir });
    assert.deepEqual(result.scannedFiles, ["mcp_config.json"]);
    assert.deepEqual(result.entries.map((e) => e.normalizedUrl), ["https://mcp.example.com/mcp"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
