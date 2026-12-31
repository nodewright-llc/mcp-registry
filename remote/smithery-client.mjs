import { smitheryMap } from "../lib/smithery-map.mjs";
import { matchSmithery, smitheryRef, normSlug } from "../lib/smithery.mjs";

function start(match, catalog) {
  const byId = id => document.getElementById(id);
  const input = byId("input");
  const output = byId("output");
  const rows = byId("rows");
  const message = byId("message");
  const copy = byId("copy");

  // Live status comes from our public provenance API, asked only by registry
  // server names from our own mapping. Nothing from the pasted config is sent.
  async function refreshStatus(cells) {
    const matched = cells.filter(c => c.change.name);
    if (!matched.length) return;
    const names = [...new Set(matched.map(c => c.change.name))].sort().slice(0, 50);
    const found = new Map();
    try {
      const res = await fetch("https://mcp.nodewright.com/status/api/provenance.json?servers=" + encodeURIComponent(names.join(",")),
        { method: "GET", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        for (const s of Array.isArray(data?.servers) ? data.servers : []) {
          if (typeof s?.name === "string") found.set(s.name, s);
        }
      }
    } catch {
      // Status stays unavailable. The fixed config is already shown.
    }
    for (const { change, status, official } of matched) {
      const s = found.get(change.name);
      status.textContent = s && typeof s.status === "string" ? s.status : "Not tracked";
      if (s && s.official === true) official.textContent = "Yes";
    }
  }

  function reset() {
    output.value = message.textContent = "";
    rows.replaceChildren();
    copy.disabled = true;
    byId("report").hidden = true;
  }
  input.oninput = reset;
  byId("convert").onclick = () => {
    reset();
    try {
      const { fixed, changes } = match({ config: input.value }, catalog, true);
      const cells = [];
      for (const change of changes) {
        const row = document.createElement("tr");
        const note = change.keyRemoved ? " (Smithery key removed)" : "";
        const status = document.createElement("td");
        for (const value of [(change.old || "Unsupported URL") + note, change.remote_url || (change.name ? "Local only" : "No match"),
          change.confidence]) {
          const cell = document.createElement("td");
          cell.textContent = value;
          row.append(cell);
        }
        status.textContent = change.name ? "Checking" : "";
        row.append(status);
        const official = document.createElement("td");
        official.textContent = change.official ? "Yes" : change.name ? "Not confirmed" : "";
        row.append(official);
        const why = document.createElement("td");
        why.textContent = change.why || "";
        row.append(why);
        rows.append(row);
        cells.push({ change, status, official });
      }
      refreshStatus(cells);
      byId("report").hidden = !changes.length;
      output.value = fixed;
      copy.disabled = false;
      const count = changes.filter(c => c.remote_url).length;
      message.textContent = changes.length ? count + " of " + changes.length + " replaced." : "No Smithery entries found.";
    } catch {
      message.textContent = "Use valid JSON with mcpServers or servers. Remove comments, trailing commas and duplicate keys.";
    }
  };
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(output.value);
      message.textContent = "Copied.";
    } catch {
      output.select();
      message.textContent = "Copy the selected text manually.";
    }
  };
}

// Wrangler can insert esbuild name annotations into serialized functions.
// The browser only needs the function value, not its debugging name.
export const smitheryScript = `const __name = fn => fn;
const TRANSPORT_SUFFIX = new Set(["mcp", "sse", "http", "message"]);
const normSlug = ${normSlug};
const smitheryRef = ${smitheryRef};
(${start})(${matchSmithery}, ${JSON.stringify(smitheryMap)});`;
