import { smitheryMap } from "../lib/smithery-map.mjs";
import { matchSmithery } from "../lib/smithery.mjs";
import { STATE_LABEL } from "../status/src/state.mjs";

function start(match, catalog, labels) {
  function statusLabel(server) {
    if (typeof server?.status !== "string") return "Not tracked";
    if (server.status === "up" && ["oauth", "auth_required"].includes(server.auth_mode)) return "Reachable (sign-in required)";
    return Object.hasOwn(labels, server.status) ? labels[server.status] : labels.unknown;
  }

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
    const asked = new Set(names);
    let found = null;
    try {
      const res = await fetch("https://mcp.nodewright.com/status/api/provenance.json?servers=" + encodeURIComponent(names.join(",")),
        { method: "GET", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.servers)) found = new Map(data.servers.map(s => [s?.name, s]));
      }
    } catch {
      // Status stays unavailable. The fixed config is already shown.
    }
    for (const { change, status, official } of matched) {
      const s = found?.get(change.name);
      status.textContent = !found || !asked.has(change.name) ? "Status unavailable" :
        statusLabel(s);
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
        const note = (change.keyRemoved ? " (Smithery key removed)" : "") +
          (change.headersRemoved ? " (Headers with keys removed. Review before connecting.)" : "");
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
    } catch (err) {
      message.textContent = err?.userMessage || "Could not read this config.";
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
(${start})(${matchSmithery}, ${JSON.stringify(smitheryMap)}, ${JSON.stringify(STATE_LABEL)});`;
