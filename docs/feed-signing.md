# Verifying a tool-change feed

The JSON feed, the Atom feed, the RSS feed, and each per-server history JSON
are signed with Ed25519. The signature covers the exact response body bytes.

Pin the public key, or its fingerprint, before you verify anything. The
fingerprint is published in the repository README under "Feed signing
fingerprint". `X-NodeWright-Key-Id` (and the JSON `keyId` field) is the first
16 hex characters of that fingerprint. Do not trust `X-NodeWright-Public-Key`
on its own: whoever sends the response can put any key there.

| Header | Value |
| --- | --- |
| `X-NodeWright-Ed25519` | Standard base64 signature, or `unsigned` when the signing secret is not set |
| `X-NodeWright-Key-Id` | First 16 hex characters of the pinned fingerprint |
| `X-NodeWright-Public-Key` | Raw 32-byte public key. Not a source of trust |

Also check `generatedAt` on a JSON feed. Reject a feed that is older than you
accept, for example more than a day.

The private key is the Worker secret `FEED_SIGNING_PRIVATE_KEY` on
`nodewright-mcp-status`: a PKCS#8 PEM private key. Generate
it locally, set it through the Cloudflare API, then delete or vault the local
file. Do not commit it.

```sh
openssl genpkey -algorithm ED25519 -out feed-private.pem
```

## Check a feed

Save the GET body. Use the pinned public key, not the key header.

```sh
curl -sD headers.txt -o feed.bin https://mcp.nodewright.com/status/feeds/changes.json
```

Confirm the key id matches the pinned fingerprint, then verify with Node.js 18
or newer and no extra packages. `PINNED_KEY_B64` is the key you saved from
`/status/about` or from `/status/feeds/public-key.txt` the first time, and
checked against the README fingerprint.

```sh
KEY_ID="$(awk 'tolower($0) ~ /^x-nodewright-key-id:/ { print $2 }' headers.txt | tr -d '\r')"
SIG_B64="$(awk 'tolower($0) ~ /^x-nodewright-ed25519:/ { print $2 }' headers.txt | tr -d '\r')"
PINNED_KEY_B64="paste-the-pinned-key" KEY_ID="$KEY_ID" SIG_B64="$SIG_B64" node --input-type=module -e '
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
const raw = Buffer.from(process.env.PINNED_KEY_B64, "base64");
if (raw.length !== 32) throw new Error("pinned key must be 32 bytes");
const fingerprint = createHash("sha256").update(raw).digest("hex");
const pinnedId = fingerprint.slice(0, 16);
if (!process.env.KEY_ID || process.env.KEY_ID !== pinnedId) {
  throw new Error(`key id ${process.env.KEY_ID || "(missing)"} does not match pinned ${pinnedId}`);
}
const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
const key = createPublicKey({ key: spki, format: "der", type: "spki" });
const ok = verify(null, readFileSync("feed.bin"), key, Buffer.from(process.env.SIG_B64, "base64"));
if (!ok) process.exit(1);
console.log("signature ok", fingerprint);
'
```

The same steps apply to `/status/feeds/changes.atom`, `/status/feeds/changes.rss`,
and `/status/feeds/servers/<slug>.json`. All four are signed.

Feeds contain hashes, safe tool names, the change type (`added`, `removed` or
`changed`), the changed field names and timestamps. Feeds also include
newly required input names and changes to safety labels. Those labels are
the server's own claims. Feeds omit tool descriptions. A name that is not
a short token is published as
`name-sha256:<hash>`.
