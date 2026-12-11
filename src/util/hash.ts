const encoder = new TextEncoder();

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const PREFIX_RE = /^[0-9a-f]{4}$/;

export function isVideoId(value: unknown): value is string {
  return typeof value === "string" && VIDEO_ID_RE.test(value);
}

export function isPrefix(value: string): boolean {
  return PREFIX_RE.test(value);
}

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (const byte of view) out += byte.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

/** Bucket key: the first 32 hex characters of SHA-256(videoId). */
export async function videoKey(videoId: string): Promise<string> {
  return (await sha256Hex(videoId)).slice(0, 32);
}

/** Lookup prefix: the first 4 hex characters of SHA-256(videoId). */
export async function videoPrefix(videoId: string): Promise<string> {
  return (await sha256Hex(videoId)).slice(0, 4);
}

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded =
    text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Compares two strings in time that depends only on their lengths. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  // Hashing first makes both sides the same length, so no length leaks.
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}
