import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { LOCK_COPY_JS, MCP_LOCK_COMMAND, renderOverview } from "../status/src/pages.mjs";

const nowMs = Date.parse("2026-12-12T12:00:00Z");
const degraded = {
  slug: "fern", name: "Fern", state: "degraded",
  lastChange: new Date(nowMs - 60000).toISOString(), breakingChange: false,
};

function changes({ html }, heading) {
  const section = html.split(`<h2>${heading}</h2>`)[1].split("</table>")[0];
  return [...section.matchAll(/<tr><td>(.*?)(?=<tr>|<\/tbody>)/g)].map(([, row]) => row.replace(/<td class="[^"]*">/g, "<td>").split("<td>")[5]);
}

test("both overview tables label every state change", () => {
  const up = { ...degraded, slug: "moss", name: "Moss", state: "up" };
  const page = renderOverview({ servers: [degraded, up], nowMs });
  assert.deepEqual(changes(page, "Needs attention"), ["State change"]);
  assert.deepEqual(changes(page, "Recently changed"), ["State change", "State change"]);
});

test("breaking changes take priority and missing changes show n/a", () => {
  const servers = [
    { ...degraded, breakingChange: true },
    { ...degraded, slug: "reed", name: "Reed", lastChange: null },
  ];
  assert.deepEqual(changes(renderOverview({ servers, nowMs }), "Needs attention"), ["Breaking", "n/a"]);
});

for (const mode of ["missing", "rejected", "success"]) {
  test(`lock copy with clipboard ${mode}`, async () => {
    let selected, written, reset, delay;
    const code = { textContent: MCP_LOCK_COMMAND };
    const strip = { querySelector: selector => selector === ".lock-cmd code" ? code : null };
    const button = {
      textContent: "Copy",
      getAttribute: key => key === "data-copy-lock" ? MCP_LOCK_COMMAND : null,
      closest: selector => selector === "#mcp-lock" ? strip : null,
    };
    const clipboard = mode === "missing" ? undefined : {
      async writeText(value) {
        if (mode === "rejected") throw new Error("Denied");
        written = value;
      },
    };
    runInNewContext(LOCK_COPY_JS, {
      document: { querySelector: () => button },
      navigator: { clipboard },
      window: { getSelection: () => ({ selectAllChildren(node) { selected = node; } }) },
      clearTimeout() {},
      setTimeout(fn, ms) { reset = fn; delay = ms; },
    });
    assert.equal(typeof button.onclick, "function");
    await button.onclick();
    assert.equal(button.textContent, mode === "success" ? "Copied" : "Copy failed");
    assert.equal(selected, mode === "success" ? undefined : code);
    assert.equal(written, mode === "success" ? MCP_LOCK_COMMAND : undefined);
    assert.equal(delay, 1600);
    reset();
    assert.equal(button.textContent, "Copy");
  });
}
