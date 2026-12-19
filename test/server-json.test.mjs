// server.json must pass the official MCP Registry schema's own limits, or a
// publish is refused. The schema caps the top-level description at 100.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const serverJson = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"));

test("server.json description is 1 to 100 characters, as the registry schema requires", () => {
  assert.equal(typeof serverJson.description, "string");
  const length = Array.from(serverJson.description).length;
  assert.ok(length >= 1 && length <= 100, `description is ${length} characters`);
});
