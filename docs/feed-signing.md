# Verifying a tool-change feed

The JSON feed, the Atom feed, and each per-server history JSON are signed with
Ed25519. The signature covers the exact response body bytes.

| Header | Value |
| --- | --- |
| `X-NodeWright-Ed25519` | Standard base64 signature, or `unsigned` when the signing secret is not set |
| `X-NodeWright-Public-Key` | Raw 32-byte Ed25519 public key, standard base64 |

The same public key is on <https://mcp.nodewright.com/status/feeds/public-key.txt>
and on the [method page](https://mcp.nodewright.com/status/about) once the
secret is set.

The private key is the Worker secret `FEED_SIGNING_PRIVATE_KEY` on
`nodewright-mcp-status`: a PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`). Generate
it locally and set it through the Cloudflare API. Do not commit it, and do not
put it in `wrangler.toml`.

```sh
openssl genpkey -algorithm ED25519 -out feed-private.pem
```

The status Worker derives the public key from that PEM. There is no second
secret to keep in sync.

## Check a feed

Save the GET body and the two headers. The body must be the bytes the server
sent. Pretty-printing the JSON breaks the signature.

```sh
curl -sD headers.txt -o feed.bin https://mcp.nodewright.com/status/feeds/changes.json
```

Then, with Node.js 18 or newer and no extra packages:

```sh
PUBLIC_KEY_B64="$(awk 'tolower($0) ~ /^x-nodewright-public-key:/ { print $2 }' headers.txt | tr -d '\r')"
SIG_B64="$(awk 'tolower($0) ~ /^x-nodewright-ed25519:/ { print $2 }' headers.txt | tr -d '\r')"
PUBLIC_KEY_B64="$PUBLIC_KEY_B64" SIG_B64="$SIG_B64" node --input-type=module -e '
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
const raw = Buffer.from(process.env.PUBLIC_KEY_B64, "base64");
if (raw.length !== 32) throw new Error("public key must be 32 bytes");
const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
const key = createPublicKey({ key: spki, format: "der", type: "spki" });
const ok = verify(null, readFileSync("feed.bin"), key, Buffer.from(process.env.SIG_B64, "base64"));
if (!ok) process.exit(1);
console.log("signature ok");
'
```

The same steps work for `/status/feeds/changes.atom`, `/status/feeds/changes.rss`
and `/status/feeds/servers/<slug>.json`. The published public key is the
`X-NodeWright-Public-Key` header, the body of `/status/feeds/public-key.txt`,
and the key printed on `/status/about`.

Feeds contain hashes, tool names, the change type (`added`, `removed` or
`changed`) and timestamps. They do not contain tool descriptions.
