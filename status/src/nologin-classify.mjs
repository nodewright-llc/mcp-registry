const priority = new Set("delete destroy drop remove exec execute deploy revoke grant".split(" "));
const write = new Set("create update write set send upload install put post patch insert add restart start stop".split(" "));
const read = new Set("get list search read fetch find query describe check lookup".split(" "));
const safeName = /^[A-Za-z0-9_.:/-]{1,64}$/;

function splitWords(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase().split(/[ _.:/-]+/).filter(Boolean);
}

function hint(name, annotations) {
  const usable = typeof name === "string" && !name.startsWith("name-sha256:");
  const words = usable ? splitWords(name) : [];
  const [first, second] = words;
  const readOnly = annotations?.readOnlyHint;
  // A dotted namespace can prefix the operation, as in app.delete_user.
  const dot = usable ? name.lastIndexOf(".") : -1;
  const namespaced = (words.length >= 3 && priority.has(second)) ||
    (dot >= 0 && priority.has(splitWords(name.slice(dot + 1))[0]));
  if (!read.has(first) && (priority.has(first) || priority.has(words.at(-1)) || namespaced)) {
    return readOnly === true ? "conflict" : "name_priority";
  }
  if (readOnly === true) return null;
  if (readOnly === false || annotations?.destructiveHint === true) return "annotation";
  return !read.has(first) && (write.has(first) || write.has(second)) ? "name_write" : null;
}

// Server names (including demo names) do not change the classification.
export function classifyNologin(input) {
  if (!input) return null;
  const { kind, stage, httpStatus, tools } = input;
  const result = { stage, httpStatus, toolCount: null, writeToolCount: 0, priorityToolCount: 0, listHash: null, reasons: [] };
  if (kind === "signin" || kind === "forbidden") {
    return { ...result, label: kind === "signin" ? "signin_required" : "signin_or_blocked" };
  }
  if (kind !== "listed" || !Array.isArray(tools) || input.complete === false) return null;
  result.toolCount = input.toolCount ?? tools.length;
  result.listHash = input.listHash ?? null;
  for (const tool of tools) {
    const name = tool?.name;
    const rule = hint(name, tool?.annotations);
    if (!rule) continue;
    if (rule === "name_priority" || rule === "conflict") result.priorityToolCount++;
    else result.writeToolCount++;
    if (result.reasons.length < 3 && typeof name === "string" && safeName.test(name)) {
      result.reasons.push({ name, rule });
    }
  }
  if (result.priorityToolCount) result.label = "answers_priority_tools";
  else if (result.writeToolCount) result.label = "answers_write_tools";
  else result.label = tools.length ? "answers_without_signin" : "answers_without_signin_empty";
  return result;
}
