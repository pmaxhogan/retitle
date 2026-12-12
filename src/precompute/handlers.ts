// Request handlers and the scheduled tick for precompute. They talk to storage only through
// PrecomputeStore and never log video or channel ids.

import { parseFeed } from "./atom.ts";
import type { FeedEntry } from "./atom.ts";
import { open, seal } from "./crypto.ts";
import {
  authUrl,
  exchangeCode,
  listSubscriptions,
  refreshAccessToken,
  revokeToken,
  signState,
  verifyState,
} from "./google.ts";
import { parseChannelList } from "./import.ts";
import { connectPage, privacyPage, resultPage } from "./pages.ts";
import { firstAttemptAt, isTooOld, nextPollAt } from "./schedule.ts";
import { googleEnabled } from "./types.ts";
import type { PrecomputeDeps } from "./types.ts";
import {
  callbackKey,
  channelIdFromTopic,
  channelSecret,
  constantTimeEqual,
  feedUrl,
  parseVerification,
  subscribe,
  topicUrl,
  verifySignature,
} from "./websub.ts";

const MAX_FORM_CHARS = 410_000;
const MAX_IMPORT_TEXT_CHARS = 400_000;
const MAX_IMPORT_IDS = 2000;
const MAX_PUSH_BYTES = 1024 * 1024;
const MIN_LEASE_SECONDS = 3600;
const STATE_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

const SECURITY_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  // no-transform: a proxy in front (Cloudflare's analytics, for one) may not add a script.
  "cache-control": "no-store, no-transform",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: SECURITY_HEADERS });
}

function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed", { status: 405, headers: { allow } });
}

function errorPage(title: string, line: string, status: number): Response {
  return html(resultPage({ title, lines: [line] }), status);
}

/**
 * Read a request body of at most maxBytes, or null when it is larger. Counts bytes as they
 * stream in and cancels the stream past the cap, so an oversized chunked body is never buffered.
 */
async function readBody(req: Request, maxBytes: number): Promise<ArrayBuffer | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return null;
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

/** Read a form-encoded body, or null when it is larger than the cap. */
async function readForm(req: Request): Promise<URLSearchParams | null> {
  const body = await readBody(req, MAX_FORM_CHARS);
  return body ? new URLSearchParams(new TextDecoder().decode(body)) : null;
}

/** True when the callback URL's `k` parameter is the key issued for this channel. */
async function callbackKeyOk(deps: PrecomputeDeps, channelId: string, url: URL): Promise<boolean> {
  const given = url.searchParams.get("k") ?? "";
  const expected = await callbackKey(await deps.store.getMasterKey(), channelId);
  return constantTimeEqual(expected, given);
}

async function inviteAccepted(deps: PrecomputeDeps, token: string | null): Promise<boolean> {
  const trimmed = token?.trim() ?? "";
  const hash = trimmed ? await deps.sha256Hex(trimmed) : null;
  return deps.store.checkInvite(hash, deps.cfg.publicMode);
}

export function handleConnect(req: Request, deps: PrecomputeDeps): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  return html(
    connectPage({ googleEnabled: googleEnabled(deps.cfg), publicMode: deps.cfg.publicMode }),
  );
}

export function handlePrivacy(req: Request, repoUrl: string): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  return html(privacyPage(repoUrl));
}

export async function handleImport(req: Request, deps: PrecomputeDeps): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed("POST");
  const form = await readForm(req);
  if (!form) return errorPage("Too large", "That input is too large. Split it up.", 413);
  if (!(await inviteAccepted(deps, form.get("token")))) {
    return errorPage("Not allowed", "That invite token was not accepted.", 403);
  }
  const text = (form.get("text") ?? "").slice(0, MAX_IMPORT_TEXT_CHARS);
  const parsed = parseChannelList(text);
  const ids = parsed.channelIds.slice(0, MAX_IMPORT_IDS);
  const overLimit = parsed.channelIds.length - ids.length;
  if (ids.length === 0) {
    return html(
      resultPage({
        title: "Nothing to import",
        lines: [
          "No channel ids were found.",
          `${parsed.unresolved.length} entries looked like channels but have no id in the text. Use a Takeout or OPML export, or channel links of the form youtube.com/channel/UC...`,
        ],
      }),
      400,
    );
  }
  const res = await deps.store.addChannels(ids, "manual", deps.now());
  const known = Math.max(0, ids.length - res.added - res.dropped);
  deps.log({ event: "precompute.import", added: res.added, known, dropped: res.dropped });
  const lines = [`Added ${res.added} new channels.`, `${known} were already on the list.`];
  if (res.dropped + overLimit > 0) {
    lines.push(`${res.dropped + overLimit} were not added because of list limits.`);
  }
  if (parsed.unresolved.length > 0) {
    lines.push(
      `${parsed.unresolved.length} entries looked like channels but have no id in the text, so they were skipped.`,
    );
  }
  lines.push(`The list now has ${res.total} channels.`);
  return html(resultPage({ title: "Import finished", lines }));
}

export async function handleGoogleStart(req: Request, deps: PrecomputeDeps): Promise<Response> {
  if (!googleEnabled(deps.cfg)) return notFound();
  if (req.method !== "POST") return methodNotAllowed("POST");
  const form = await readForm(req);
  if (!form) return errorPage("Too large", "That input is too large.", 413);
  if (!(await inviteAccepted(deps, form.get("token")))) {
    return errorPage("Not allowed", "That invite token was not accepted.", 403);
  }
  const nonce = deps.randomId().replace(/[^A-Za-z0-9_-]/g, "");
  if (nonce.length < 8) return errorPage("Error", "Could not start sign-in.", 500);
  const masterKey = await deps.store.getMasterKey();
  const state = await signState(masterKey, deps.now() + STATE_TTL_MS, nonce.slice(0, 64));
  const location = authUrl({
    clientId: deps.cfg.googleClientId ?? "",
    redirectUri: `${deps.cfg.origin}/connect/google/callback`,
    state,
    offline: true,
  });
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

export async function handleGoogleCallback(req: Request, deps: PrecomputeDeps): Promise<Response> {
  if (!googleEnabled(deps.cfg)) return notFound();
  if (req.method !== "GET") return methodNotAllowed("GET");
  const fail = (line: string): Response => errorPage("Sign-in failed", line, 400);
  const url = new URL(req.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const masterKey = await deps.store.getMasterKey();
  if (!(await verifyState(masterKey, state, deps.now()))) {
    return fail("This sign-in link is invalid or expired. Start again.");
  }
  if (url.searchParams.get("error") || !code) {
    return fail("Google did not grant access, so nothing was saved.");
  }
  const tokens = await exchangeCode(deps.fetchFn, {
    clientId: deps.cfg.googleClientId ?? "",
    clientSecret: deps.cfg.googleClientSecret ?? "",
    redirectUri: `${deps.cfg.origin}/connect/google/callback`,
    code,
  });
  if (!tokens.ok) return fail("Google rejected the sign-in. Start again.");
  if (!tokens.refreshToken) {
    await revokeToken(deps.fetchFn, tokens.accessToken);
    return fail(
      "Google did not return a long-lived token. Remove this app in your Google account permissions and start again.",
    );
  }
  const refreshToken = tokens.refreshToken;
  try {
    const subs = await listSubscriptions(deps.fetchFn, tokens.accessToken);
    if (!subs.ok) {
      await revokeToken(deps.fetchFn, refreshToken);
      return fail("Could not read your subscriptions, so nothing was saved.");
    }
    const now = deps.now();
    const added = await deps.store.addChannels(subs.channelIds, "api", now);
    const manageCode = deps.randomId() + deps.randomId();
    await deps.store.saveGoogleToken({
      id: deps.randomId(),
      enc: await seal(deps.cfg.googleTokenKey ?? "", refreshToken),
      manageHash: await deps.sha256Hex(manageCode),
      now,
    });
    deps.log({
      event: "precompute.google.connected",
      found: subs.channelIds.length,
      added: added.added,
    });
    const lines = [
      `Found ${subs.channelIds.length} subscriptions; ${added.added} were new.`,
      "They are merged into a shared list that is not linked to you. The server re-reads your subscriptions once a day.",
    ];
    if (subs.truncated) lines.push("Your list was longer than the limit, so only part was read.");
    return html(resultPage({ title: "Connected", lines, manageCode }));
  } catch {
    await revokeToken(deps.fetchFn, refreshToken);
    return fail("Something went wrong, so nothing was saved.");
  }
}

export async function handleGoogleDisconnect(
  req: Request,
  deps: PrecomputeDeps,
): Promise<Response> {
  if (!googleEnabled(deps.cfg)) return notFound();
  if (req.method !== "POST") return methodNotAllowed("POST");
  const form = await readForm(req);
  if (!form) return errorPage("Too large", "That input is too large.", 413);
  const neutral = html(
    resultPage({
      title: "Disconnect",
      lines: [
        "If that code matched a connection, it has been disconnected and its access revoked.",
      ],
    }),
  );
  const code = (form.get("code") ?? "").trim();
  if (!code) return neutral;
  try {
    const row = await deps.store.findGoogleTokenByManageHash(await deps.sha256Hex(code));
    if (!row) return neutral;
    const refreshToken = await open(deps.cfg.googleTokenKey ?? "", row.enc);
    if (refreshToken) await revokeToken(deps.fetchFn, refreshToken);
    await deps.store.deleteGoogleToken(row.id);
    deps.log({ event: "precompute.google.disconnected" });
  } catch {
    deps.log({ event: "precompute.google.disconnect_error" });
  }
  return neutral;
}

function validChannelId(id: string): boolean {
  return channelIdFromTopic(topicUrl(id)) === id;
}

export async function handleWebSubVerify(
  req: Request,
  channelId: string,
  deps: PrecomputeDeps,
): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed("GET");
  const url = new URL(req.url);
  if (!validChannelId(channelId) || !(await callbackKeyOk(deps, channelId, url))) {
    return notFound();
  }
  const query = parseVerification(url);
  if (!query || query.topic !== topicUrl(channelId)) return notFound();
  const known = await deps.store.hasChannel(channelId);
  if (query.mode === "subscribe") {
    if (!known) return notFound();
    // The hub's value is only a hint: keep it within [1 hour, the configured lease].
    const maxLease = Math.max(MIN_LEASE_SECONDS, deps.cfg.hubLeaseSeconds);
    const lease = Math.min(maxLease, Math.max(MIN_LEASE_SECONDS, query.leaseSeconds ?? maxLease));
    await deps.store.markHubVerified(channelId, deps.now() + lease * 1000);
  } else if (known) {
    return notFound();
  }
  return new Response(query.challenge, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function newEntries(entries: FeedEntry[], channelId: string | null, now: number) {
  const seen = new Set<string>();
  const items: { videoId: string; notBefore: number }[] = [];
  for (const e of entries) {
    if (channelId !== null && e.channelId !== channelId) continue;
    // Shorts never get a title, so one is not worth a place in the queue.
    if (e.isShort) continue;
    if (isTooOld(e.published, now) || seen.has(e.videoId)) continue;
    seen.add(e.videoId);
    items.push({ videoId: e.videoId, notBefore: firstAttemptAt(e.published, now) });
  }
  return items;
}

export async function handleWebSubPush(
  req: Request,
  channelId: string,
  deps: PrecomputeDeps,
): Promise<Response> {
  if (req.method !== "POST") return methodNotAllowed("POST");
  const done = new Response(null, { status: 204 });
  try {
    if (!validChannelId(channelId)) return done;
    if (!(await callbackKeyOk(deps, channelId, new URL(req.url)))) return done;
    const body = await readBody(req, MAX_PUSH_BYTES);
    if (!body) return done;
    const secret = await channelSecret(await deps.store.getMasterKey(), channelId);
    if (!(await verifySignature(secret, body, req.headers.get("x-hub-signature")))) {
      deps.log({ event: "precompute.push.bad_signature" });
      return done;
    }
    if (!(await deps.store.hasChannel(channelId))) return done;
    const now = deps.now();
    const items = newEntries(parseFeed(new TextDecoder().decode(body)), channelId, now);
    const queued = items.length > 0 ? await deps.store.enqueueVideos(items, "push", now) : 0;
    deps.log({ event: "precompute.push", entries: items.length, queued });
  } catch {
    deps.log({ event: "precompute.push.error" });
  }
  return done;
}

export interface TickBudget {
  hub: number;
  feeds: number;
  google: number;
}

export interface TickResult {
  unsubscribed: number;
  hubRequested: number;
  hubFailed: number;
  feedsPolled: number;
  feedsGone: number;
  feedErrors: number;
  queued: number;
  googlePulled: number;
  googleFailed: number;
  googleRevoked: number;
}

export async function tickPrecompute(
  deps: PrecomputeDeps,
  budget: TickBudget = { hub: 20, feeds: 5, google: 1 },
): Promise<TickResult> {
  const r: TickResult = {
    unsubscribed: 0,
    hubRequested: 0,
    hubFailed: 0,
    feedsPolled: 0,
    feedsGone: 0,
    feedErrors: 0,
    queued: 0,
    googlePulled: 0,
    googleFailed: 0,
    googleRevoked: 0,
  };
  const { store, cfg, fetchFn } = deps;
  const hubRequest = async (id: string, mode: "subscribe" | "unsubscribe") => {
    const secret = await channelSecret(await store.getMasterKey(), id);
    return subscribe(fetchFn, {
      callbackUrl: `${cfg.origin}/websub/${id}?k=${await callbackKey(await store.getMasterKey(), id)}`,
      channelId: id,
      secret,
      leaseSeconds: cfg.hubLeaseSeconds,
      mode,
    });
  };

  try {
    for (const id of await store.expireChannels(deps.now())) {
      try {
        await hubRequest(id, "unsubscribe");
      } catch {
        // Best effort: the hub lease lapses on its own.
      }
      r.unsubscribed++;
    }
  } catch {
    deps.log({ event: "precompute.tick.expire_error" });
  }

  try {
    for (const id of await store.dueHubRenewals(deps.now(), budget.hub)) {
      try {
        const res = await hubRequest(id, "subscribe");
        await store.markHubRequested(id, deps.now());
        if (res.ok) r.hubRequested++;
        else r.hubFailed++;
      } catch {
        r.hubFailed++;
      }
    }
  } catch {
    deps.log({ event: "precompute.tick.hub_error" });
  }

  try {
    for (const id of await store.dueFeedPolls(deps.now(), budget.feeds)) {
      const now = deps.now();
      const next = nextPollAt(now, id, cfg.feedPollSeconds * 1000);
      try {
        const res = await fetchFn(feedUrl(id), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (res.status === 404) {
          await store.markHubGone(id);
          r.feedsGone++;
          continue;
        }
        if (!res.ok) {
          r.feedErrors++;
          await store.markFeedPolled(id, next);
          continue;
        }
        const items = newEntries(parseFeed(await res.text()), id, now);
        if (items.length > 0) r.queued += await store.enqueueVideos(items, "feed", now);
        await store.markFeedPolled(id, next);
        r.feedsPolled++;
      } catch {
        r.feedErrors++;
        try {
          await store.markFeedPolled(id, next);
        } catch {
          // Leave it due; the next tick retries.
        }
      }
    }
  } catch {
    deps.log({ event: "precompute.tick.feed_error" });
  }

  if (googleEnabled(cfg)) {
    try {
      for (const row of await store.dueGoogleTokens(deps.now(), budget.google)) {
        try {
          const refreshToken = await open(cfg.googleTokenKey ?? "", row.enc);
          if (!refreshToken) {
            await store.markGooglePulled(row.id, deps.now(), false);
            r.googleFailed++;
            continue;
          }
          const access = await refreshAccessToken(fetchFn, {
            clientId: cfg.googleClientId ?? "",
            clientSecret: cfg.googleClientSecret ?? "",
            refreshToken,
          });
          if (!access.ok) {
            if (access.error === "invalid_grant") {
              await store.deleteGoogleToken(row.id);
              r.googleRevoked++;
            } else {
              await store.markGooglePulled(row.id, deps.now(), false);
              r.googleFailed++;
            }
            continue;
          }
          const subs = await listSubscriptions(fetchFn, access.accessToken);
          if (!subs.ok) {
            await store.markGooglePulled(row.id, deps.now(), false);
            r.googleFailed++;
            continue;
          }
          const now = deps.now();
          await store.addChannels(subs.channelIds, "api", now);
          await store.markGooglePulled(row.id, now, true);
          r.googlePulled++;
        } catch {
          r.googleFailed++;
        }
      }
    } catch {
      deps.log({ event: "precompute.tick.google_error" });
    }
  }

  deps.log({ event: "precompute.tick", ...r });
  return r;
}
