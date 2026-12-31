// Same-origin favicon proxy for the ecosystem map. Third-party icon services
// answer 404 for hosts without an icon, and browsers log every 404 as a console
// error. This route always answers 200 with an image: the real icon when one
// exists, otherwise a tiny transparent PNG so the page shows its monogram.
// It only ever fetches the fixed icon service below, never a caller URL, and
// the route only asks it about hosts we track.

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_ICON_BYTES = 200_000;
const ICON_TTL = 7 * 86400;
const MISS_TTL = 86400;

// 1x1 transparent PNG.
export const TRANSPARENT_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

export function isFaviconHost(host) {
  return typeof host === "string" && host.length <= 253 && HOSTNAME.test(host);
}

function imageResponse(body, type, maxAge) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": type,
      "cache-control": maxAge > 0 ? `public, max-age=${maxAge}` : "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

export function blank(maxAge = MISS_TTL) {
  return imageResponse(TRANSPARENT_PNG, "image/png", maxAge);
}

async function fetchIcon(url) {
  const res = await fetch(url, { redirect: "follow", headers: { accept: "image/*" }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) return null;
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("image/") || type === "image/svg+xml") return null;
  let bytes;
  if (res.body) {
    const reader = res.body.getReader();
    const buffer = new Uint8Array(MAX_ICON_BYTES);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_ICON_BYTES) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    bytes = buffer.subarray(0, size);
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
  }
  if (!bytes.length || bytes.length > MAX_ICON_BYTES) return null;
  return { bytes, type };
}

export async function faviconResponse(host) {
  if (!isFaviconHost(host)) return blank();
  const sources = [
    `https://icons.duckduckgo.com/ip3/${host}.ico`,
    `https://www.google.com/s2/favicons?domain=${host}&sz=64`,
  ];
  for (const url of sources) {
    try {
      const icon = await fetchIcon(url);
      if (icon) return imageResponse(icon.bytes, icon.type, ICON_TTL);
    } catch {
      // Try the next source, then fall back to the blank image.
    }
  }
  return blank();
}
