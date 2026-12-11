import type { Env } from "../env.ts";
import {
  DEFAULT_FEED_POLL_SECONDS,
  DEFAULT_HUB_LEASE_SECONDS,
  handleConnect,
  handleGoogleCallback,
  handleGoogleDisconnect,
  handleGoogleStart,
  handleImport,
  handlePrivacy,
  handleWebSubPush,
  handleWebSubVerify,
  type PrecomputeConfig,
  type PrecomputeDeps,
  type PrecomputeStore,
} from "../precompute/index.ts";
import { getStore } from "../store/client.ts";
import { base64Url, sha256Hex } from "../util/hash.ts";
import { errorJson, parseIntVar } from "../util/http.ts";
import { clockSeconds, resolveFetch, type Ctx, type Deps } from "./context.ts";
import { addressHash } from "./public.ts";

const DEFAULT_ORIGIN = "https://retitle.maxhogan.dev";
const DEFAULT_REPO = "https://github.com/pmaxhogan/retitle";
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
/** POSTs to /connect/* per address per minute. */
const CONNECT_PER_MIN = 20;

export function precomputeEnabled(env: Env): boolean {
  return env.PRECOMPUTE !== "false";
}

const seconds = (ms: number) => Math.floor(ms / 1000);
const secondsUp = (ms: number) => Math.ceil(ms / 1000);

/** The handlers speak epoch milliseconds; the Store keeps seconds like everything else. */
function precomputeStore(env: Env): PrecomputeStore {
  const store = getStore(env);
  const channelsMax = parseIntVar(env.CHANNELS_MAX, 5000);
  const limits = {
    perDay: parseIntVar(env.PRECOMPUTE_PER_DAY, 300),
    wantedMax: parseIntVar(env.WANTED_MAX, 5000),
  };
  return {
    getMasterKey: () => store.getMasterKey(),
    checkInvite: (hash, publicMode) => store.checkInvite(hash, publicMode),
    addChannels: (ids, source, now) => store.addChannels(ids, source, seconds(now), channelsMax),
    hasChannel: (id) => store.hasChannel(id),
    dueHubRenewals: (now, limit) => store.dueHubRenewals(seconds(now), limit),
    markHubRequested: (id, now) => store.markHubRequested(id, seconds(now)),
    markHubVerified: (id, leaseUntil) => store.markHubVerified(id, seconds(leaseUntil)),
    markHubGone: (id) => store.markHubGone(id),
    dueFeedPolls: (now, limit) => store.dueFeedPolls(seconds(now), limit),
    markFeedPolled: (id, next) => store.markFeedPolled(id, secondsUp(next)),
    expireChannels: (now) => store.expireChannels(seconds(now)),
    enqueueVideos: (items, origin, now) =>
      store.enqueueVideos(
        items.map((i) => ({ videoId: i.videoId, notBefore: secondsUp(i.notBefore) })),
        origin,
        seconds(now),
        limits,
      ),
    saveGoogleToken: (row) => store.saveGoogleToken({ ...row, now: seconds(row.now) }),
    dueGoogleTokens: (now, limit) => store.dueGoogleTokens(seconds(now), limit),
    markGooglePulled: (id, now, ok) => store.markGooglePulled(id, seconds(now), ok),
    deleteGoogleToken: (id) => store.deleteGoogleToken(id),
    findGoogleTokenByManageHash: (hash) => store.findGoogleTokenByManageHash(hash),
  };
}

function precomputeConfig(env: Env): PrecomputeConfig {
  const origin = (env.PUBLIC_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, "");
  return {
    origin,
    publicMode: env.PUBLIC_MODE === "true",
    googleClientId: env.GOOGLE_CLIENT_ID || undefined,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET || undefined,
    googleTokenKey: env.GOOGLE_TOKEN_KEY || undefined,
    hubLeaseSeconds: DEFAULT_HUB_LEASE_SECONDS,
    feedPollSeconds: DEFAULT_FEED_POLL_SECONDS,
  };
}

/** A quiet tick is not worth a log line; the handlers never put an id in an entry. */
function logEntry(entry: Record<string, unknown>): void {
  if (entry["event"] === "precompute.tick") {
    const busy = Object.entries(entry).some(
      ([k, v]) => k !== "event" && typeof v === "number" && v !== 0,
    );
    if (!busy) return;
  }
  console.log(JSON.stringify(entry));
}

export function makePrecomputeDeps(env: Env, deps: Deps): PrecomputeDeps {
  const nowMs = () => (deps.now ?? Date.now)();
  return {
    store: precomputeStore(env),
    cfg: precomputeConfig(env),
    fetchFn: resolveFetch(deps),
    now: nowMs,
    randomId: () => base64Url(crypto.getRandomValues(new Uint8Array(16))),
    sha256Hex,
    log: logEntry,
  };
}

/**
 * The /connect, /privacy and /websub routes, or null for any other path. The handlers check
 * the invite token themselves, so there is no bearer check here.
 */
export async function precomputeRoute(c: Ctx, pathname: string): Promise<Response | null> {
  const websub = /^\/websub\/([^/]+)$/.exec(pathname)?.[1];
  const isConnect = pathname === "/connect" || pathname.startsWith("/connect/");
  if (pathname === "/privacy") {
    return handlePrivacy(c.request, c.env.REPO_URL || DEFAULT_REPO);
  }
  if (!isConnect && websub === undefined) return null;
  if (!precomputeEnabled(c.env)) return errorJson(404, "not_found");

  const pre = makePrecomputeDeps(c.env, c.deps);
  const req = c.request;
  if (websub !== undefined) {
    if (!CHANNEL_ID_RE.test(websub)) return errorJson(404, "not_found");
    return req.method === "GET"
      ? handleWebSubVerify(req, websub, pre)
      : handleWebSubPush(req, websub, pre);
  }

  const post = req.method === "POST";
  switch (pathname) {
    case "/connect":
      return handleConnect(req, pre);
    case "/connect/google/callback":
      return handleGoogleCallback(req, pre);
    case "/connect/import":
    case "/connect/google/start":
    case "/connect/google/disconnect": {
      if (post) {
        const limited = await connectLimit(c);
        if (limited !== null) return limited;
      }
      const handler =
        pathname === "/connect/import"
          ? handleImport
          : pathname === "/connect/google/start"
            ? handleGoogleStart
            : handleGoogleDisconnect;
      return handler(req, pre);
    }
    default:
      return errorJson(404, "not_found");
  }
}

/** 20 a minute per address, counted under a salted daily hash like public mode's limit. */
async function connectLimit(c: Ctx): Promise<Response | null> {
  const now = clockSeconds(c.deps);
  const hash = await addressHash(c.request.headers.get("cf-connecting-ip"), now);
  const hit = await getStore(c.env).hit(
    `a:${hash ?? "unknown"}:conn:min`,
    60,
    CONNECT_PER_MIN,
    now,
  );
  if (hit.ok) return null;
  return new Response("Too many requests. Wait a minute and try again.", {
    status: 429,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "retry-after": String(hit.retryAfterSec),
    },
  });
}
