import { base64UrlDecode } from "../util/hash.ts";

/** Verifies the Cloudflare Access assertion (RS256 JWT) against the team's published keys. */

export interface Jwk {
  kty?: string;
  kid?: string;
  n?: string;
  e?: string;
}

/** Fetches a team's keys; tests inject a fake, production reads the certs URL. */
export type JwksSource = (team: string) => Promise<Jwk[]>;

export interface AccessEnv {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

const HEADER = "cf-access-jwt-assertion";
const CLOCK_TOLERANCE_S = 30;
const KEY_TTL_MS = 10 * 60_000;
/** An unknown key id refetches at most this often, so forged ids cannot hammer the certs URL. */
const REFETCH_MIN_MS = 60_000;
const MAX_TOKEN_LENGTH = 8192;

type KeyCache = { fetchedAt: number; keys: Map<string, Promise<CryptoKey>> };
const cache = new Map<string, KeyCache>();

/** Test hook: forget every cached key set. */
export function clearAccessCache(): void {
  cache.clear();
}

export function accessConfigured(env: AccessEnv): boolean {
  return normalizeTeam(env.ACCESS_TEAM_DOMAIN) !== "" && (env.ACCESS_AUD ?? "") !== "";
}

function normalizeTeam(value: string | undefined): string {
  return (value ?? "")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
}

async function defaultJwks(team: string): Promise<Jwk[]> {
  const response = await fetch(`https://${team}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`jwks http ${String(response.status)}`);
  const body = (await response.json()) as { keys?: unknown } | null;
  return Array.isArray(body?.keys) ? (body.keys as Jwk[]) : [];
}

function importKey(jwk: Jwk): Promise<CryptoKey> {
  if (typeof jwk.n !== "string" || typeof jwk.e !== "string") {
    return Promise.reject(new Error("bad jwk"));
  }
  return crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

async function keyFor(
  team: string,
  kid: string,
  source: JwksSource,
  nowMs: number,
): Promise<CryptoKey | null> {
  let entry = cache.get(team);
  const age = entry === undefined ? Infinity : nowMs - entry.fetchedAt;
  if (age > KEY_TTL_MS || (entry?.keys.has(kid) !== true && age > REFETCH_MIN_MS)) {
    const keys = new Map<string, Promise<CryptoKey>>();
    for (const jwk of await source(team)) {
      if (jwk.kty === "RSA" && typeof jwk.kid === "string") keys.set(jwk.kid, importKey(jwk));
    }
    entry = { fetchedAt: nowMs, keys };
    cache.set(team, entry);
  }
  return (await entry?.keys.get(kid)) ?? null;
}

function decodeObject(segment: string): Record<string, unknown> | null {
  const bytes = base64UrlDecode(segment);
  if (bytes === null) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** True when the request carries a valid Access assertion for this application. */
export async function verifyAccess(
  request: Request,
  env: AccessEnv,
  options: { jwks?: JwksSource; nowMs?: number } = {},
): Promise<boolean> {
  if (!accessConfigured(env)) return false;
  const team = normalizeTeam(env.ACCESS_TEAM_DOMAIN);
  const audience = env.ACCESS_AUD ?? "";
  const token = request.headers.get(HEADER);
  if (token === null || token.length > MAX_TOKEN_LENGTH) return false;

  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [headerPart = "", payloadPart = "", signaturePart = ""] = parts;
  const header = decodeObject(headerPart);
  const payload = decodeObject(payloadPart);
  const signature = base64UrlDecode(signaturePart);
  if (header === null || payload === null || signature === null) return false;
  if (header["alg"] !== "RS256" || typeof header["kid"] !== "string") return false;

  const nowMs = options.nowMs ?? Date.now();
  try {
    const key = await keyFor(team, header["kid"], options.jwks ?? defaultJwks, nowMs);
    if (key === null) return false;
    const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed);
    return ok && claimsValid(payload, team, audience, Math.floor(nowMs / 1000));
  } catch {
    // A failed key fetch or a malformed key means "not authenticated".
    return false;
  }
}

function claimsValid(
  payload: Record<string, unknown>,
  team: string,
  audience: string,
  nowS: number,
): boolean {
  const { aud, exp, nbf, iss } = payload;
  const audiences = Array.isArray(aud) ? aud : [aud];
  return (
    iss === `https://${team}` &&
    audiences.includes(audience) &&
    typeof exp === "number" &&
    exp + CLOCK_TOLERANCE_S > nowS &&
    (nbf === undefined || (typeof nbf === "number" && nbf - CLOCK_TOLERANCE_S <= nowS))
  );
}
