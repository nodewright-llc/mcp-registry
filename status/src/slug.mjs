// Registry name <-> URL slug. io.github.owner/repo -> io-github-owner--repo.
// Lowercase; dots become "-", the first slash becomes "--", any other
// character outside [a-z0-9-] becomes "-". Slugs are permanent once stored.

const MAX_SLUG_CHARS = 200;

export function slugify(name) {
  const text = String(name ?? "").trim().toLowerCase();
  const slash = text.indexOf("/");
  const clean = (part) => part.replace(/[^a-z0-9-]/g, "-");
  const raw = slash === -1 ? clean(text) : `${clean(text.slice(0, slash))}--${clean(text.slice(slash + 1))}`;
  const slug = raw.replace(/^-+|-+$/g, "").slice(0, MAX_SLUG_CHARS).replace(/-+$/, "");
  return slug || "server";
}

// Assigns unique slugs to names in order. taken: slugs already in use (Set).
// A collision gets -2, -3, ... appended. Returns Map(name -> slug).
export function assignSlugs(names, taken = new Set()) {
  const used = new Set(taken);
  const out = new Map();
  for (const name of names) {
    const base = slugify(name);
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    out.set(name, slug);
  }
  return out;
}

// A slug as it may appear in a URL path: lowercase letters, digits and dashes.
export function isValidSlug(slug) {
  return typeof slug === "string" && slug.length > 0 && slug.length <= MAX_SLUG_CHARS + 4 && /^[a-z0-9][a-z0-9-]*$/.test(slug);
}
