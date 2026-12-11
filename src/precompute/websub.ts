// WebSub (PubSubHubbub) helpers for YouTube channel feeds.

import type { FetchFn } from "../types.ts";

export const HUB_URL = "https://pubsubhubbub.appspot.com/subscribe";

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const TIMEOUT_MS = 10_000;

export function topicUrl(channelId: string): string {
  return `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`;
}

export function feedUrl(channelId: string): string {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
}

export function channelIdFromTopic(topic: string): string | null {
  let url: URL;
  try {
    url = new URL(topic);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "www.youtube.com") return null;
  if (url.pathname !== "/xml/feeds/videos.xml" && url.pathname !== "/feeds/videos.xml") return null;
  const id = url.searchParams.get("channel_id");
  return id !== null && CHANNEL_ID.test(id) ? id : null;
}

export function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hmacHex(
  hash: "SHA-1" | "SHA-256",
  key: string,
  data: ArrayBuffer | string,
): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash },
    false,
    ["sign"],
  );
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return toHex(await crypto.subtle.sign("HMAC", cryptoKey, bytes));
}

/** Compare two strings without an early exit on the first differing character. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Per-channel hub secret derived from the master key, so none needs to be stored. */
export async function channelSecret(masterKey: string, channelId: string): Promise<string> {
  return hmacHex("SHA-256", masterKey, `websub:${channelId}`);
}

/** Per-channel key carried in the callback URL, so only the hub's requests are honoured. */
export async function callbackKey(masterKey: string, channelId: string): Promise<string> {
  return (await hmacHex("SHA-256", masterKey, `cb:${channelId}`)).slice(0, 32);
}

export interface SubscribeOptions {
  callbackUrl: string;
  channelId: string;
  secret: string;
  leaseSeconds: number;
  mode: "subscribe" | "unsubscribe";
}

export function buildSubscribeRequest(o: SubscribeOptions): { url: string; init: RequestInit } {
  const body = new URLSearchParams({
    "hub.callback": o.callbackUrl,
    "hub.topic": topicUrl(o.channelId),
    "hub.mode": o.mode,
    "hub.verify": "async",
    "hub.secret": o.secret,
    "hub.lease_seconds": String(o.leaseSeconds),
  });
  return {
    url: HUB_URL,
    init: {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    },
  };
}

/** The hub answers 202 (or 204) when it accepted the request; verification comes later. */
export async function subscribe(
  fetchFn: FetchFn,
  o: SubscribeOptions,
): Promise<{ ok: boolean; status: number }> {
  const req = buildSubscribeRequest(o);
  try {
    const res = await fetchFn(req.url, { ...req.init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { ok: res.status === 202 || res.status === 204, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

export interface VerifyQuery {
  mode: "subscribe" | "unsubscribe";
  topic: string;
  challenge: string;
  leaseSeconds: number | null;
}

export function parseVerification(url: URL): VerifyQuery | null {
  const mode = url.searchParams.get("hub.mode");
  const topic = url.searchParams.get("hub.topic");
  const challenge = url.searchParams.get("hub.challenge");
  if (mode !== "subscribe" && mode !== "unsubscribe") return null;
  if (!topic || !challenge) return null;
  const lease = url.searchParams.get("hub.lease_seconds");
  const seconds = lease !== null && /^\d{1,10}$/.test(lease) ? Number(lease) : null;
  return { mode, topic, challenge, leaseSeconds: seconds };
}

/** Check an X-Hub-Signature header (`sha1=<hex>` or `sha256=<hex>`) against the raw body. */
export async function verifySignature(
  secret: string,
  body: ArrayBuffer,
  header: string | null,
): Promise<boolean> {
  if (!header) return false;
  const match = /^(sha1|sha256)=([0-9a-fA-F]+)$/.exec(header.trim());
  if (!match) return false;
  const hash = match[1] === "sha1" ? "SHA-1" : "SHA-256";
  const expected = await hmacHex(hash, secret, body);
  return constantTimeEqual(expected, (match[2] ?? "").toLowerCase());
}
