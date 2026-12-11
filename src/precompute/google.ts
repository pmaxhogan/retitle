// One-time Google sign-in used to read a user's YouTube subscriptions. All network access
// goes through the injected fetch function; nothing here throws, and error values are short
// codes that never contain a response body or a token.

import type { FetchFn } from "../types.ts";
import { constantTimeEqual, hmacHex } from "./websub.ts";

export const GOOGLE_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const SUBSCRIPTIONS_URL = "https://www.googleapis.com/youtube/v3/subscriptions";
const TIMEOUT_MS = 10_000;
const MAX_PAGES = 200;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const NONCE = /^[A-Za-z0-9_-]{8,64}$/;

export function authUrl(o: {
  clientId: string;
  redirectUri: string;
  state: string;
  offline?: boolean;
}): string {
  const params = new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    response_type: "code",
    scope: GOOGLE_SCOPE,
    state: o.state,
    include_granted_scopes: "false",
    access_type: o.offline ? "offline" : "online",
  });
  if (o.offline) params.set("prompt", "consent");
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

function formInit(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
}

function errorCode(status: number, json: unknown): string {
  const code =
    json && typeof json === "object" ? (json as Record<string, unknown>)["error"] : undefined;
  if (typeof code === "string" && /^[a-z_]{1,40}$/.test(code)) return code;
  return `http_${status}`;
}

export async function exchangeCode(
  fetchFn: FetchFn,
  o: { clientId: string; clientSecret: string; redirectUri: string; code: string },
): Promise<
  { ok: true; accessToken: string; refreshToken: string | null } | { ok: false; error: string }
> {
  let res: Response;
  try {
    res = await fetchFn(
      TOKEN_URL,
      formInit({
        grant_type: "authorization_code",
        code: o.code,
        client_id: o.clientId,
        client_secret: o.clientSecret,
        redirect_uri: o.redirectUri,
      }),
    );
  } catch {
    return { ok: false, error: "network_error" };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // Handled below.
  }
  if (!res.ok) return { ok: false, error: errorCode(res.status, json) };
  const body = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const access = body["access_token"];
  if (typeof access !== "string" || access === "") return { ok: false, error: "bad_response" };
  const refresh = body["refresh_token"];
  return {
    ok: true,
    accessToken: access,
    refreshToken: typeof refresh === "string" && refresh !== "" ? refresh : null,
  };
}

/** Trade a stored refresh token for a short-lived access token. */
export async function refreshAccessToken(
  fetchFn: FetchFn,
  o: { clientId: string; clientSecret: string; refreshToken: string },
): Promise<{ ok: true; accessToken: string } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await fetchFn(
      TOKEN_URL,
      formInit({
        grant_type: "refresh_token",
        refresh_token: o.refreshToken,
        client_id: o.clientId,
        client_secret: o.clientSecret,
      }),
    );
  } catch {
    return { ok: false, error: "network_error" };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // Handled below.
  }
  if (!res.ok) return { ok: false, error: errorCode(res.status, json) };
  const access = (
    json && typeof json === "object" ? json : ({} as Record<string, unknown>)
  ) as Record<string, unknown>;
  const token = access["access_token"];
  if (typeof token !== "string" || token === "") return { ok: false, error: "bad_response" };
  return { ok: true, accessToken: token };
}

interface SubscriptionsPage {
  nextPageToken?: unknown;
  items?: unknown;
}

export async function listSubscriptions(
  fetchFn: FetchFn,
  accessToken: string,
  maxChannels = 5000,
): Promise<{ ok: true; channelIds: string[]; truncated: boolean } | { ok: false; error: string }> {
  const ids = new Set<string>();
  let pageToken: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ part: "snippet", mine: "true", maxResults: "50" });
    if (pageToken) params.set("pageToken", pageToken);
    let res: Response;
    try {
      res = await fetchFn(`${SUBSCRIPTIONS_URL}?${params.toString()}`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: "network_error" };
    }
    if (!res.ok) {
      if (res.status === 401) return { ok: false, error: "unauthorized" };
      if (res.status === 403) return { ok: false, error: "forbidden" };
      if (res.status === 429) return { ok: false, error: "rate_limited" };
      return { ok: false, error: `http_${res.status}` };
    }
    let data: SubscriptionsPage;
    try {
      data = (await res.json()) as SubscriptionsPage;
    } catch {
      return { ok: false, error: "bad_response" };
    }
    if (!data || typeof data !== "object") return { ok: false, error: "bad_response" };
    const items = Array.isArray(data.items) ? (data.items as unknown[]) : [];
    for (const item of items) {
      const id = (item as { snippet?: { resourceId?: { channelId?: unknown } } } | null)?.snippet
        ?.resourceId?.channelId;
      if (typeof id !== "string" || !CHANNEL_ID.test(id)) continue;
      if (ids.size >= maxChannels && !ids.has(id)) {
        return { ok: true, channelIds: [...ids], truncated: true };
      }
      ids.add(id);
    }
    if (typeof data.nextPageToken !== "string" || data.nextPageToken === "") break;
    pageToken = data.nextPageToken;
  }
  return { ok: true, channelIds: [...ids], truncated: false };
}

export async function revokeToken(fetchFn: FetchFn, token: string): Promise<boolean> {
  try {
    const res = await fetchFn(REVOKE_URL, formInit({ token }));
    return res.ok;
  } catch {
    return false;
  }
}

/** `<expiresAt>.<nonce>.<hex hmac>`: ties the OAuth round trip to this server and a deadline. */
export async function signState(
  masterKey: string,
  expiresAt: number,
  nonce: string,
): Promise<string> {
  if (!NONCE.test(nonce)) throw new Error("invalid nonce");
  const payload = `${expiresAt}.${nonce}`;
  return `${payload}.${await hmacHex("SHA-256", masterKey, `oauth:${payload}`)}`;
}

export async function verifyState(masterKey: string, state: string, now: number): Promise<boolean> {
  const parts = state.split(".");
  if (parts.length !== 3) return false;
  const [expires, nonce, sig] = parts as [string, string, string];
  if (!/^\d{1,16}$/.test(expires) || !NONCE.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) {
    return false;
  }
  const expected = await hmacHex("SHA-256", masterKey, `oauth:${expires}.${nonce}`);
  if (!constantTimeEqual(expected, sig)) return false;
  return now <= Number(expires);
}
