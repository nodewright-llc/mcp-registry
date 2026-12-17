// Ed25519 signatures for the public tool-change feeds.
//
// The private key is a PKCS#8 PEM in the Worker secret FEED_SIGNING_PRIVATE_KEY.
// It is never read from the repo. The public key is derived at request time
// and sent as the X-NodeWright-Public-Key response header (raw 32-byte key,
// standard base64). X-NodeWright-Ed25519 is the signature over the exact
// response body bytes, or the word "unsigned" when the secret is missing.
//
// Verify with Node (no extra packages), after saving the GET body as feed.bin:
//
//   import { createPublicKey, verify } from "node:crypto";
//   import { readFileSync } from "node:fs";
//   const raw = Buffer.from(process.env.PUBLIC_KEY_B64, "base64");
//   const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
//   const key = createPublicKey({ key: spki, format: "der", type: "spki" });
//   const ok = verify(null, readFileSync("feed.bin"), key, Buffer.from(process.env.SIG_B64, "base64"));

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function normalizePem(text) {
  let value = String(text ?? "").trim();
  if (!value) return "";
  if (value.includes("\\n")) value = value.replace(/\\n/g, "\n");
  return value;
}

function privateKeyFromPem(pem) {
  const text = normalizePem(pem);
  if (!text) return null;
  try {
    const key = createPrivateKey(text);
    if (key.asymmetricKeyType !== "ed25519") return null;
    return key;
  } catch {
    return null;
  }
}

export function keyFingerprint(publicKeyB64) {
  const raw = Buffer.from(String(publicKeyB64 ?? ""), "base64");
  if (raw.length !== 32) return null;
  return createHash("sha256").update(raw).digest("hex");
}

export function keyIdFromPublicKey(publicKeyB64) {
  const fingerprint = keyFingerprint(publicKeyB64);
  return fingerprint ? fingerprint.slice(0, 16) : null;
}

export function publicKeyFromPem(pem) {
  const key = privateKeyFromPem(pem);
  if (!key) return null;
  const jwk = createPublicKey(key).export({ format: "jwk" });
  if (typeof jwk.x !== "string") return null;
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

// Signs the exact UTF-8 bytes of body. Returns null when no key is configured.
export function signUtf8(pem, body) {
  const key = privateKeyFromPem(pem);
  if (!key) return null;
  const bytes = Buffer.from(body, "utf8");
  const signature = sign(null, bytes, key).toString("base64");
  const publicKey = publicKeyFromPem(pem);
  return { signature, publicKey, keyId: keyIdFromPublicKey(publicKey) };
}

export function verifyUtf8(publicKeyB64, body, signatureB64) {
  const raw = Buffer.from(String(publicKeyB64 ?? ""), "base64");
  if (raw.length !== 32) return false;
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  try {
    return verify(null, Buffer.from(body, "utf8"), key, Buffer.from(String(signatureB64 ?? ""), "base64"));
  } catch {
    return false;
  }
}

export function signatureHeaders(pem, body) {
  try {
    const signed = signUtf8(pem, body);
    if (!signed?.signature || !signed.publicKey || !signed.keyId) {
      return { "x-nodewright-ed25519": "unsigned" };
    }
    return {
      "x-nodewright-ed25519": signed.signature,
      "x-nodewright-key-id": signed.keyId,
      "x-nodewright-public-key": signed.publicKey,
    };
  } catch {
    return { "x-nodewright-ed25519": "unsigned" };
  }
}
