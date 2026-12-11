// AES-256-GCM sealing for secrets kept at rest. Format: "v1.<iv>.<ciphertext>", base64url.

const IV_BYTES = 12;

function toB64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("bad base64url");
  const padded = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function importKey(keyB64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(keyB64.trim()), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("key must be 32 bytes");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function seal(keyB64: string, plaintext: string): Promise<string> {
  const key = await importKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext)),
  );
  return `v1.${toB64Url(iv)}.${toB64Url(data)}`;
}

/** Returns null for a wrong key, a tampered value or any malformed input. */
export async function open(keyB64: string, sealed: string): Promise<string | null> {
  try {
    const parts = sealed.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return null;
    const iv = fromB64Url(parts[1] ?? "");
    if (iv.length !== IV_BYTES) return null;
    const key = await importKey(keyB64);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      fromB64Url(parts[2] ?? ""),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
