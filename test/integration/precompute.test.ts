import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import type { Deps } from "../../src/api/context.ts";
import { runTick } from "../../src/api/tick.ts";
import { seal } from "../../src/precompute/crypto.ts";
import { callbackKey, channelSecret, hmacHex, topicUrl } from "../../src/precompute/websub.ts";
import type { FetchFn } from "../../src/types.ts";
import { fakeYouTube } from "../unit/core/fakes.ts";
import { call, dumpStore, env, get, harness, newToken, NOW, send, store } from "./helpers.ts";

const DAY = 86400;
const HOUR = 3600;
const day = (t: number): number => t - (t % DAY);
const hour = (t: number): number => t - (t % HOUR);
const CH = "UCabcdefghijklmnopqrstuv";
const CH2 = "UCzyxwvutsrqponmlkjihgfe";
const CH3 = "UC0123456789012345678901";
const KEY_B64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const GOOGLE = {
  GOOGLE_CLIENT_ID: "cid",
  GOOGLE_CLIENT_SECRET: "csecret",
  GOOGLE_TOKEN_KEY: KEY_B64,
};
const ORIGIN = "https://retitle.maxhogan.dev";

beforeEach(async () => {
  await reset();
});

// ------------------------------------------------------------------ fake network

interface Seen {
  url: string;
  body: string;
}

/** Hub, YouTube feeds and Google endpoints. DeArrow answers "no community title". */
function network() {
  const seen: Seen[] = [];
  const feeds = new Map<string, Response>();
  const google = {
    token: () => Response.json({ access_token: "at", refresh_token: "rt" }),
    subscriptions: (): Response => subscriptions([CH]),
  };
  const fetchFn: FetchFn = async (input, init) => {
    const url = String(input);
    seen.push({ url, body: typeof init?.body === "string" ? init.body : "" });
    if (url.startsWith("https://pubsubhubbub.appspot.com/"))
      return new Response(null, { status: 202 });
    if (url.startsWith("https://www.youtube.com/feeds/videos.xml")) {
      const id = new URL(url).searchParams.get("channel_id") ?? "";
      return feeds.get(id)?.clone() ?? new Response("nope", { status: 500 });
    }
    if (url.startsWith("https://oauth2.googleapis.com/token")) return google.token();
    if (url.startsWith("https://oauth2.googleapis.com/revoke")) return new Response("{}");
    if (url.startsWith("https://www.googleapis.com/youtube/v3/subscriptions")) {
      return google.subscriptions();
    }
    if (url.includes("sponsor.ajay.app")) return new Response("[]", { status: 404 });
    return new Response("{}", { status: 500 });
  };
  const hub = (mode: string) =>
    seen.filter(
      (s) =>
        s.url.startsWith("https://pubsubhubbub.appspot.com/") &&
        s.body.includes(`hub.mode=${mode}`),
    );
  return { seen, feeds, google, fetchFn, hub };
}

const subscriptions = (ids: string[]): Response =>
  Response.json({ items: ids.map((c) => ({ snippet: { resourceId: { channelId: c } } })) });

function atomFeed(...entries: { id: string; channel: string; publishedMs: number }[]): string {
  const body = entries
    .map((e) => {
      const iso = new Date(e.publishedMs).toISOString();
      return `<entry><id>yt:video:${e.id}</id><yt:videoId>${e.id}</yt:videoId><yt:channelId>${e.channel}</yt:channelId><title>T</title><published>${iso}</published><updated>${iso}</updated></entry>`;
    })
    .join("");
  return `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">${body}</feed>`;
}

const form = (fields: Record<string, string>, path: string, headers: Record<string, string> = {}) =>
  send("POST", path, new URLSearchParams(fields).toString(), undefined, {
    "content-type": "application/x-www-form-urlencoded",
    ...headers,
  });

const rows = <T>(sql: string) =>
  runInDurableObject(store(), (_i, state) => state.storage.sql.exec(sql).toArray() as T[]);

/** The `k` the hub echoes back on every callback to a channel's URL. */
async function callbackUrl(channel: string, extra = ""): Promise<string> {
  const key = await callbackKey(await store().getMasterKey(), channel);
  return `/websub/${channel}?k=${key}${extra}`;
}

async function verifyQuery(channel: string, lease = 432000, mode = "subscribe"): Promise<string> {
  const params = new URLSearchParams({
    "hub.mode": mode,
    "hub.topic": topicUrl(channel),
    "hub.challenge": "challenge-123",
    "hub.lease_seconds": String(lease),
  });
  return callbackUrl(channel, `&${params.toString()}`);
}

// ------------------------------------------------------------------ the master key

describe("store: master key and invites", () => {
  it("creates the master key once and keeps it", async () => {
    const first = await store().getMasterKey();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await store().getMasterKey()).toBe(first);
  });

  it("accepts any live token as an invite, and everyone in public mode", async () => {
    const live = await newToken("friend", "reader");
    const revoked = await newToken("gone");
    await store().revokeToken(revoked.id, NOW);
    expect(await store().checkInvite(live.hash, false)).toBe(true);
    expect(await store().checkInvite(revoked.hash, false)).toBe(false);
    expect(await store().checkInvite("0".repeat(64), false)).toBe(false);
    expect(await store().checkInvite(null, false)).toBe(false);
    expect(await store().checkInvite(null, true)).toBe(true);
    expect(await store().checkInvite("0".repeat(64), true)).toBe(false);
  });
});

// ------------------------------------------------------------------ the channel list

describe("store: channels", () => {
  const add = (ids: string[], source: "manual" | "api" = "manual", now = NOW, max = 5000) =>
    store().addChannels(ids, source, now, max);

  it("adds valid ids once and ignores the rest", async () => {
    expect(await add([CH, CH, "not-a-channel", "UCshort", CH2])).toEqual({
      added: 2,
      total: 2,
      dropped: 0,
    });
    expect(await add([CH])).toEqual({ added: 0, total: 2, dropped: 0 });
    expect(await store().hasChannel(CH)).toBe(true);
    expect(await store().hasChannel(CH3)).toBe(false);
  });

  it("counts what the cap refuses, and still refreshes known channels", async () => {
    expect(await add([CH, CH2, CH3], "manual", NOW, 2)).toEqual({ added: 2, total: 2, dropped: 1 });
    expect(await add([CH, CH3], "manual", NOW + 5, 2)).toEqual({ added: 0, total: 2, dropped: 1 });
  });

  it("starts new channels due at once with no hub state", async () => {
    await add([CH]);
    expect(
      await rows(
        "SELECT source, added_at, last_seen_at, hub_requested_at, hub_lease_until, hub_gone, next_poll_at FROM channels",
      ),
    ).toEqual([
      {
        source: "manual",
        added_at: day(NOW),
        last_seen_at: day(NOW),
        hub_requested_at: 0,
        hub_lease_until: 0,
        hub_gone: 0,
        next_poll_at: NOW,
      },
    ]);
  });

  it("lets a manual add win over api, but never the other way", async () => {
    await add([CH, CH2], "api");
    await add([CH], "manual", NOW + 10);
    await add([CH2], "api", NOW + 10);
    await add([CH2], "manual", NOW + 20);
    await add([CH], "api", NOW + 30);
    expect(await rows("SELECT channel_id, source FROM channels ORDER BY 1")).toEqual([
      { channel_id: CH, source: "manual" },
      { channel_id: CH2, source: "manual" },
    ]);
  });

  it("stores channel dates to the day only, and a re-list moves last_seen_at a day at a time", async () => {
    await add([CH], "api", NOW);
    await add([CH], "api", NOW + 10);
    expect(await rows("SELECT added_at, last_seen_at FROM channels")).toEqual([
      { added_at: day(NOW), last_seen_at: day(NOW) },
    ]);
    await add([CH], "api", NOW + 2 * DAY);
    expect(await rows("SELECT added_at, last_seen_at FROM channels")).toEqual([
      { added_at: day(NOW), last_seen_at: day(NOW + 2 * DAY) },
    ]);
  });

  it("expires api channels after 30 days unseen, 50 a call, and never manual ones", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `UC${String(i).padStart(22, "0")}`);
    await add(many, "api", NOW - 31 * DAY);
    await add([CH], "manual", NOW - 90 * DAY);
    await add([CH2], "api", NOW - 29 * DAY);
    expect(await store().expireChannels(NOW)).toHaveLength(50);
    expect(await store().expireChannels(NOW)).toHaveLength(10);
    expect(await store().expireChannels(NOW)).toEqual([]);
    expect(await rows("SELECT channel_id FROM channels ORDER BY 1")).toEqual([
      { channel_id: CH },
      { channel_id: CH2 },
    ]);
  });
});

describe("store: hub renewals and feed polls", () => {
  it("renews channels whose lease ends within a day, at most once an hour, oldest first", async () => {
    await store().addChannels([CH, CH2, CH3], "manual", NOW, 5000);
    await store().markHubRequested(CH2, NOW - 7200);
    await store().markHubRequested(CH3, NOW - 100);
    expect(await store().dueHubRenewals(NOW, 10)).toEqual([CH, CH2]);
    expect(await store().dueHubRenewals(NOW, 1)).toEqual([CH]);

    await store().markHubVerified(CH, NOW + 2 * DAY);
    await store().markHubVerified(CH2, NOW + DAY - 1);
    await store().markHubVerified(CH3, NOW + 2 * DAY);
    expect(await store().dueHubRenewals(NOW, 10)).toEqual([CH2]);
    await store().markHubRequested(CH2, NOW);
    expect(await store().dueHubRenewals(NOW + 3599, 10)).toEqual([]);
    expect(await store().dueHubRenewals(NOW + 3601, 10)).toContain(CH2);
  });

  it("leaves gone channels alone, for renewals and feed polls", async () => {
    await store().addChannels([CH, CH2], "manual", NOW, 5000);
    await store().markHubGone(CH);
    expect(await store().dueHubRenewals(NOW, 10)).toEqual([CH2]);
    expect(await store().dueFeedPolls(NOW, 10)).toEqual([CH2]);
  });

  it("polls feeds when due, oldest first, and schedules the next poll", async () => {
    await store().addChannels([CH], "manual", NOW - 100);
    await store().addChannels([CH2], "manual", NOW - 50);
    await store().addChannels([CH3], "manual", NOW + 1000);
    expect(await store().dueFeedPolls(NOW, 10)).toEqual([CH, CH2]);
    expect(await store().dueFeedPolls(NOW, 1)).toEqual([CH]);
    await store().markFeedPolled(CH, NOW + DAY);
    expect(await store().dueFeedPolls(NOW, 10)).toEqual([CH2]);
    expect(await store().dueFeedPolls(NOW + DAY, 10)).toEqual([CH2, CH3, CH]);
  });
});

describe("store: queueing videos ahead of demand", () => {
  const limits = { perDay: 300, wantedMax: 5000 };
  const items = (n: number, notBefore = NOW + 60) =>
    Array.from({ length: n }, (_, i) => ({
      videoId: `pre${String(i).padStart(8, "0")}`,
      notBefore,
    }));

  it("queues each video once, with its own not-before and the given origin", async () => {
    expect(await store().enqueueVideos(items(3), "push", NOW, limits)).toBe(3);
    expect(await store().enqueueVideos(items(3), "push", NOW, limits)).toBe(0);
    expect(
      await rows("SELECT origin, not_before, attempts FROM wanted GROUP BY origin, not_before"),
    ).toEqual([{ origin: "push", not_before: NOW + 60, attempts: 0 }]);
    expect((await store().stats(NOW)).wanted).toMatchObject({ push: 3, feed: 0 });
  });

  it("skips videos that already have an answer", async () => {
    await store().begin({
      tokenHash: null,
      addressHash: null,
      videoId: "pre00000000",
      now: NOW,
      publicMode: true,
      limits: {
        ...limits,
        genPerMin: 9,
        genPerDay: 9,
        publicGenPerAddressPerDay: 9,
        ytFetchPerMin: 9,
        dailyGenBudget: 9,
        dailyHaikuUsdCap: 3,
        supplyPerMin: 1,
        supplyPerDay: 1,
      },
    });
    await store().finish({
      videoId: "pre00000000",
      outcome: { kind: "none", reason: "community", detail: "d", retryAfterSec: 3600 },
      now: NOW,
      promptVersion: 1,
    });
    expect(await store().enqueueVideos(items(2), "feed", NOW, limits)).toBe(1);
  });

  it("stops at the daily cap and starts over the next UTC day", async () => {
    const capped = { perDay: 5, wantedMax: 5000 };
    expect(await store().enqueueVideos(items(8), "feed", NOW, capped)).toBe(5);
    expect(await store().enqueueVideos(items(8).slice(5), "push", NOW + 60, capped)).toBe(0);
    expect((await store().stats(NOW)).precompute.queuedToday).toBe(5);
    expect(await store().enqueueVideos(items(8).slice(5), "push", NOW + DAY, capped)).toBe(3);
    // On-demand queueing is not counted against it.
    await store().enqueueWanted(["ond00000001"], "ondemand", 0, NOW + DAY);
    expect((await store().stats(NOW + DAY)).precompute.queuedToday).toBe(3);
  });

  it("drops push and feed videos when the queue is full", async () => {
    expect(await store().enqueueVideos(items(4), "feed", NOW, { perDay: 99, wantedMax: 3 })).toBe(
      3,
    );
  });
});

describe("store: google tokens", () => {
  const save = (id: string, now = NOW) =>
    store().saveGoogleToken({ id, enc: `sealed-${id}`, manageHash: `hash-${id}`, now });

  it("finds a token by its manage hash and deletes it", async () => {
    await save("g1");
    expect(await store().findGoogleTokenByManageHash("hash-g1")).toEqual({
      id: "g1",
      enc: "sealed-g1",
    });
    expect(await store().findGoogleTokenByManageHash("nope")).toBeNull();
    await store().deleteGoogleToken("g1");
    expect(await store().findGoogleTokenByManageHash("hash-g1")).toBeNull();
  });

  it("is due a day after the last pull, oldest first", async () => {
    await save("g1", NOW - 3 * DAY);
    await save("g2", NOW - 2 * DAY);
    await save("g3", NOW - 100);
    expect((await store().dueGoogleTokens(NOW, 10)).map((t) => t.id)).toEqual(["g1", "g2"]);
    expect((await store().dueGoogleTokens(NOW, 1)).map((t) => t.id)).toEqual(["g1"]);
    expect((await store().dueGoogleTokens(NOW + DAY, 10)).map((t) => t.id)).toEqual([
      "g1",
      "g2",
      "g3",
    ]);
  });

  it("counts failures, clears them on success, and drops the token at 14", async () => {
    await save("g1", NOW - 3 * DAY);
    await store().markGooglePulled("g1", NOW, false);
    await store().markGooglePulled("g1", NOW, false);
    expect(await rows("SELECT fails, last_pull_at FROM google_tokens")).toEqual([
      { fails: 2, last_pull_at: hour(NOW) },
    ]);
    await store().markGooglePulled("g1", NOW + 1, true);
    expect(await rows("SELECT fails, last_pull_at, last_ok_at FROM google_tokens")).toEqual([
      { fails: 0, last_pull_at: hour(NOW + 1), last_ok_at: hour(NOW + 1) },
    ]);
    for (let i = 0; i < 13; i++) await store().markGooglePulled("g1", NOW + 2 + i, false);
    expect(await rows("SELECT id FROM google_tokens")).toHaveLength(1);
    await store().markGooglePulled("g1", NOW + 99, false);
    expect(await rows("SELECT id FROM google_tokens")).toEqual([]);
  });

  it("keeps nothing that links a token to a channel or a video", async () => {
    await save("g1");
    const columns = await rows<{ name: string }>(
      "SELECT name FROM pragma_table_info('google_tokens')",
    );
    expect(columns.map((c) => c.name).sort()).toEqual(
      ["created_at", "enc", "fails", "id", "last_ok_at", "last_pull_at", "manage_hash"].sort(),
    );
    const channelColumns = await rows<{ name: string }>(
      "SELECT name FROM pragma_table_info('channels')",
    );
    expect(channelColumns.map((c) => c.name)).not.toContain("token_id");
  });

  it("writes no timestamp that a token row and a channel row written together share", async () => {
    // The Google callback saves the token and adds its channels with the same clock reading.
    const at = NOW + 1234;
    await store().saveGoogleToken({ id: "g1", enc: "e", manageHash: "m", now: at });
    await store().addChannels([CH], "api", at);
    await store().markGooglePulled("g1", at, true);
    const token = (await rows<Record<string, number>>("SELECT * FROM google_tokens"))[0]!;
    const channel = (await rows<Record<string, number>>("SELECT * FROM channels"))[0]!;
    const tokenTimes = [token["created_at"], token["last_pull_at"], token["last_ok_at"]];
    const channelTimes = [channel["added_at"], channel["last_seen_at"], channel["next_poll_at"]];
    // next_poll_at is exact by design (it is the poll schedule); the stored dates must not match it.
    expect(tokenTimes.every((t) => t === hour(at))).toBe(true);
    expect(channelTimes.slice(0, 2).every((t) => t === day(at))).toBe(true);
    for (const t of tokenTimes) expect(channelTimes.slice(0, 2)).not.toContain(t);
    expect(tokenTimes).not.toContain(at);
  });
});

// ------------------------------------------------------------------ routes

describe("POST /connect/import", () => {
  const list = `${CH}\n${CH2}\nhttps://www.youtube.com/channel/${CH3}`;

  it("adds channels for a valid invite token", async () => {
    const t = await newToken("friend", "reader");
    const { res } = await call(
      harness().deps,
      form({ token: t.token, text: list }, "/connect/import"),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Added 3 new channels");
    expect((await store().stats(NOW)).precompute.channels).toEqual({ manual: 3, api: 0 });
  });

  it("refuses a bad, missing or revoked token and adds nothing", async () => {
    const revoked = await newToken("old");
    await store().revokeToken(revoked.id, NOW);
    for (const token of ["rt_wrong", "", revoked.token]) {
      const { res } = await call(harness().deps, form({ token, text: list }, "/connect/import"));
      expect(res.status, token).toBe(403);
    }
    expect((await store().stats(NOW)).precompute.channels).toEqual({ manual: 0, api: 0 });
  });

  it("needs no token in public mode", async () => {
    const { res } = await call(harness().deps, form({ text: list }, "/connect/import"), {
      PUBLIC_MODE: "true",
    });
    expect(res.status).toBe(200);
    expect((await store().stats(NOW)).precompute.channels.manual).toBe(3);
  });

  it("applies the channel cap from the environment", async () => {
    const t = await newToken();
    const { res } = await call(
      harness().deps,
      form({ token: t.token, text: list }, "/connect/import"),
      {
        CHANNELS_MAX: "2",
      },
    );
    expect(await res.text()).toContain("1 were not added because of list limits");
    expect((await store().stats(NOW)).precompute.channels.manual).toBe(2);
  });

  it("answers other methods with 405", async () => {
    const { res } = await call(harness().deps, get("/connect/import"));
    expect(res.status).toBe(405);
  });
});

describe("unknown /connect paths", () => {
  it("answers 404 for a path that is not one of the routes", async () => {
    const h = harness();
    for (const path of ["/connect/nothing", "/connect/google", "/connect/import/extra"]) {
      expect((await call(h.deps, get(path))).res.status, path).toBe(404);
    }
  });
});

describe("pages", () => {
  it("serves /connect and /privacy without a token, and HEAD too", async () => {
    const h = harness();
    expect((await call(h.deps, get("/connect"))).res.status).toBe(200);
    expect(
      (await call(h.deps, new Request("https://retitle.test/connect", { method: "HEAD" }))).res
        .status,
    ).toBe(200);
    const privacy = await call(h.deps, get("/privacy"));
    expect(privacy.res.status).toBe(200);
    expect(await privacy.res.text()).toContain("https://github.com/pmaxhogan/retitle");
    expect((await call(h.deps, send("POST", "/connect", "x"))).res.status).toBe(405);
  });

  it("shows Google sign-in only when all three secrets are set", async () => {
    const h = harness();
    expect(await (await call(h.deps, get("/connect"))).res.text()).not.toContain(
      "/connect/google/start",
    );
    expect(await (await call(h.deps, get("/connect"), GOOGLE)).res.text()).toContain(
      "/connect/google/start",
    );
    expect(
      await (await call(h.deps, get("/connect"), { ...GOOGLE, GOOGLE_TOKEN_KEY: "" })).res.text(),
    ).not.toContain("/connect/google/start");
  });

  it("takes the repository link from REPO_URL", async () => {
    const { res } = await call(harness().deps, get("/privacy"), {
      REPO_URL: "https://git.example.test/r",
    });
    expect(await res.text()).toContain("https://git.example.test/r");
  });
});

describe("PRECOMPUTE=false", () => {
  const off = { PRECOMPUTE: "false" };

  it("answers 404 for every /connect and /websub route, and keeps /privacy", async () => {
    const h = harness();
    const t = await newToken();
    const requests = [
      get("/connect"),
      form({ token: t.token, text: CH }, "/connect/import"),
      form({ token: t.token }, "/connect/google/start"),
      get("/connect/google/callback?code=x&state=y"),
      form({ code: "x" }, "/connect/google/disconnect"),
      get(await verifyQuery(CH)),
      send("POST", await callbackUrl(CH), "<feed/>"),
    ];
    for (const request of requests) {
      expect((await call(h.deps, request, { ...off, ...GOOGLE })).res.status, request.url).toBe(
        404,
      );
    }
    expect((await call(h.deps, get("/privacy"), off)).res.status).toBe(200);
    expect((await store().stats(NOW)).precompute.channels).toEqual({ manual: 0, api: 0 });
  });

  it("does not run the precompute tick", async () => {
    const net = network();
    const h = harness({ fetchFn: net.fetchFn });
    await store().addChannels([CH], "manual", NOW);
    await runTick({ ...env, ...off }, h.deps, NOW);
    expect(net.seen.filter((s) => s.url.includes("pubsubhubbub"))).toEqual([]);
  });
});

describe("the per-address limit on POST /connect/*", () => {
  const post = (path: string, ip: string) =>
    form({ token: "rt_x", text: CH, code: "c" }, path, { "cf-connecting-ip": ip });

  it("allows 20 a minute per address and then answers 429 with Retry-After", async () => {
    const h = harness();
    for (let i = 0; i < 20; i++) {
      expect((await call(h.deps, post("/connect/import", "203.0.113.5"))).res.status).toBe(403);
    }
    const limited = await call(h.deps, post("/connect/import", "203.0.113.5"));
    expect(limited.res.status).toBe(429);
    expect(Number(limited.res.headers.get("retry-after"))).toBeGreaterThan(0);
    // Shared across the three POST routes, separate per address, and per minute.
    expect(
      (await call(h.deps, post("/connect/google/start", "203.0.113.5"), GOOGLE)).res.status,
    ).toBe(429);
    expect(
      (await call(h.deps, post("/connect/google/disconnect", "203.0.113.5"), GOOGLE)).res.status,
    ).toBe(429);
    expect((await call(h.deps, post("/connect/import", "198.51.100.7"))).res.status).toBe(403);
    expect(await dumpStore()).not.toContain("203.0.113.5");
  });

  it("does not count pages, the OAuth callback or the hub", async () => {
    const h = harness();
    for (let i = 0; i < 25; i++) {
      expect(
        (await call(h.deps, get("/connect", undefined, { "cf-connecting-ip": "203.0.113.9" }))).res
          .status,
      ).toBe(200);
    }
    expect((await call(h.deps, post("/connect/import", "203.0.113.9"))).res.status).toBe(403);
  });

  it("counts requests with no address together", async () => {
    const h = harness();
    for (let i = 0; i < 20; i++)
      await call(h.deps, form({ token: "x", text: CH }, "/connect/import"));
    expect((await call(h.deps, form({ token: "x", text: CH }, "/connect/import"))).res.status).toBe(
      429,
    );
  });
});

// ------------------------------------------------------------------ WebSub

describe("GET /websub/:channelId (verification)", () => {
  it("echoes the challenge for a known channel and records the lease", async () => {
    await store().addChannels([CH], "manual", NOW);
    const { res } = await call(harness().deps, get(await verifyQuery(CH, 432000)));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("challenge-123");
    expect(await rows("SELECT hub_lease_until FROM channels")).toEqual([
      { hub_lease_until: NOW + 432000 },
    ]);
    expect((await store().stats(NOW)).precompute.hubLive).toBe(1);
  });

  it("refuses an unknown channel, a wrong key, a wrong topic and a bad channel id", async () => {
    await store().addChannels([CH], "manual", NOW);
    const h = harness();
    expect((await call(h.deps, get(await verifyQuery(CH2)))).res.status).toBe(404);
    expect(
      (await call(h.deps, get((await verifyQuery(CH)).replace(/k=[0-9a-f]+/, "k=bad")))).res.status,
    ).toBe(404);
    expect((await call(h.deps, get(`/websub/${CH}`))).res.status).toBe(404);
    const wrongTopic = (await verifyQuery(CH)).replace(
      encodeURIComponent(CH),
      encodeURIComponent(CH2),
    );
    expect((await call(h.deps, get(wrongTopic))).res.status).toBe(404);
    for (const path of [
      "/websub/short",
      "/websub/UC!bcdefghijklmnopqrstu",
      `/websub/${CH}/extra`,
    ]) {
      expect((await call(h.deps, get(path))).res.status, path).toBe(404);
    }
    expect((await call(h.deps, send("DELETE", await callbackUrl(CH)))).res.status).toBe(405);
    expect(await rows("SELECT hub_lease_until FROM channels")).toEqual([{ hub_lease_until: 0 }]);
  });

  it("confirms an unsubscribe only for a channel that is no longer listed", async () => {
    const h = harness();
    expect((await call(h.deps, get(await verifyQuery(CH, 100, "unsubscribe")))).res.status).toBe(
      200,
    );
    await store().addChannels([CH], "manual", NOW);
    expect((await call(h.deps, get(await verifyQuery(CH, 100, "unsubscribe")))).res.status).toBe(
      404,
    );
  });
});

describe("POST /websub/:channelId (push)", () => {
  const sign = async (channel: string, body: string, alg: "SHA-1" | "SHA-256" = "SHA-1") =>
    `${alg === "SHA-1" ? "sha1" : "sha256"}=${await hmacHex(alg, await channelSecret(await store().getMasterKey(), channel), body)}`;
  const nowMs = NOW * 1000;

  it("queues a new upload with a not-before after the caption wait", async () => {
    await store().addChannels([CH], "manual", NOW);
    const body = atomFeed({ id: "newvideo001", channel: CH, publishedMs: nowMs - 60_000 });
    const { res } = await call(
      harness().deps,
      send("POST", await callbackUrl(CH), body, undefined, {
        "x-hub-signature": await sign(CH, body),
      }),
    );
    expect(res.status).toBe(204);
    expect(await rows("SELECT video_id, origin, not_before, attempts FROM wanted")).toEqual([
      { video_id: "newvideo001", origin: "push", not_before: NOW - 60 + 20 * 60, attempts: 0 },
    ]);
  });

  it("accepts a sha256 signature too, and ignores old entries and other channels' videos", async () => {
    await store().addChannels([CH], "manual", NOW);
    const body = atomFeed(
      { id: "newvideo001", channel: CH, publishedMs: nowMs },
      { id: "oldvideo001", channel: CH, publishedMs: nowMs - 4 * DAY * 1000 },
      { id: "othervideo1", channel: CH2, publishedMs: nowMs },
    );
    await call(
      harness().deps,
      send("POST", await callbackUrl(CH), body, undefined, {
        "x-hub-signature": await sign(CH, body, "SHA-256"),
      }),
    );
    expect(
      (await rows<{ video_id: string }>("SELECT video_id FROM wanted")).map((r) => r.video_id),
    ).toEqual(["newvideo001"]);
  });

  it("queues nothing for a bad signature, a missing one, a wrong key or an unknown channel", async () => {
    await store().addChannels([CH], "manual", NOW);
    const body = atomFeed({ id: "newvideo001", channel: CH, publishedMs: nowMs });
    const h = harness();
    const attempts: Request[] = [
      send("POST", await callbackUrl(CH), body, undefined, {
        "x-hub-signature": "sha1=" + "0".repeat(40),
      }),
      send("POST", await callbackUrl(CH), body, undefined, {
        "x-hub-signature": await sign(CH2, body),
      }),
      send("POST", await callbackUrl(CH), body),
      send("POST", `/websub/${CH}?k=bad`, body, undefined, {
        "x-hub-signature": await sign(CH, body),
      }),
      send("POST", await callbackUrl(CH2), body, undefined, {
        "x-hub-signature": await sign(CH2, body),
      }),
    ];
    for (const request of attempts) expect((await call(h.deps, request)).res.status).toBe(204);
    expect(await rows("SELECT video_id FROM wanted")).toEqual([]);
  });

  it("respects the daily cap on precompute videos", async () => {
    await store().addChannels([CH], "manual", NOW);
    const entries = Array.from({ length: 3 }, (_, i) => ({
      id: `capvideo00${i}`,
      channel: CH,
      publishedMs: nowMs,
    }));
    const body = atomFeed(...entries);
    await call(
      harness().deps,
      send("POST", await callbackUrl(CH), body, undefined, {
        "x-hub-signature": await sign(CH, body),
      }),
      { PRECOMPUTE_PER_DAY: "2" },
    );
    expect(await rows("SELECT video_id FROM wanted")).toHaveLength(2);
  });
});

// ------------------------------------------------------------------ the tick

describe("tick: hub subscriptions", () => {
  it("asks the hub to subscribe, spaces repeats an hour apart, and stops once verified", async () => {
    const net = network();
    let clock = NOW;
    const h = harness({ fetchFn: net.fetchFn, now: () => clock * 1000 });
    await store().addChannels([CH, CH2], "manual", NOW);

    await runTick(env, h.deps, clock);
    const first = net.hub("subscribe");
    expect(first).toHaveLength(2);
    const params = new URLSearchParams(first[0]?.body);
    expect(params.get("hub.topic")).toBe(topicUrl(CH));
    expect(params.get("hub.callback")).toBe(
      `${ORIGIN}/websub/${CH}?k=${await callbackKey(await store().getMasterKey(), CH)}`,
    );
    expect(params.get("hub.secret")).toBe(await channelSecret(await store().getMasterKey(), CH));
    expect(params.get("hub.verify")).toBe("async");

    clock = NOW + 60;
    await runTick(env, h.deps, clock);
    expect(net.hub("subscribe")).toHaveLength(2);

    // The hub verifies CH; CH2 never answers, so it is asked again after the hour.
    await call(h.deps, get(await verifyQuery(CH)));
    clock = NOW + 3601;
    await runTick(env, h.deps, clock);
    expect(net.hub("subscribe")).toHaveLength(3);
    expect(new URLSearchParams(net.hub("subscribe")[2]?.body).get("hub.topic")).toBe(topicUrl(CH2));
  });

  it("renews a verified lease a day before it ends", async () => {
    const net = network();
    let clock = NOW;
    const h = harness({ fetchFn: net.fetchFn, now: () => clock * 1000 });
    await store().addChannels([CH], "manual", NOW);
    await runTick(env, h.deps, clock);
    await call(h.deps, get(await verifyQuery(CH, 5 * DAY)));
    const before = net.hub("subscribe").length;
    clock = NOW + 3 * DAY;
    await runTick(env, h.deps, clock);
    expect(net.hub("subscribe")).toHaveLength(before);
    clock = NOW + 4 * DAY + 10;
    await runTick(env, h.deps, clock);
    expect(net.hub("subscribe")).toHaveLength(before + 1);
  });

  it("unsubscribes api channels nobody has listed for 30 days, keeps manual ones", async () => {
    const net = network();
    const h = harness({ fetchFn: net.fetchFn });
    await store().addChannels([CH2], "api", NOW - 31 * DAY);
    await store().addChannels([CH3], "manual", NOW - 31 * DAY);
    await runTick(env, h.deps, NOW);
    expect(net.hub("unsubscribe")).toHaveLength(1);
    expect(new URLSearchParams(net.hub("unsubscribe")[0]?.body).get("hub.topic")).toBe(
      topicUrl(CH2),
    );
    expect(await store().hasChannel(CH2)).toBe(false);
    expect(await store().hasChannel(CH3)).toBe(true);
  });
});

describe("tick: feed polling", () => {
  it("polls a due channel, queues its new videos for later, and polls again after half a day", async () => {
    const net = network();
    let clock = NOW;
    const h = harness({ fetchFn: net.fetchFn, now: () => clock * 1000 });
    net.feeds.set(
      CH,
      new Response(
        atomFeed(
          { id: "feedvideo01", channel: CH, publishedMs: NOW * 1000 - 5 * 60_000 },
          { id: "feedvideo02", channel: CH, publishedMs: NOW * 1000 - 10 * DAY * 1000 },
        ),
      ),
    );
    await store().addChannels([CH], "manual", NOW);
    await runTick(env, h.deps, clock);
    expect(await rows("SELECT video_id, origin, not_before FROM wanted")).toEqual([
      { video_id: "feedvideo01", origin: "feed", not_before: NOW - 300 + 1200 },
    ]);
    const polls = () =>
      net.seen.filter((s) => s.url.startsWith("https://www.youtube.com/feeds/")).length;
    expect(polls()).toBe(1);

    clock = NOW + 600;
    await runTick(env, h.deps, clock);
    expect(polls()).toBe(1);
    clock = NOW + 12 * 3600 + 3 * 3600 + 1;
    await runTick(env, h.deps, clock);
    expect(polls()).toBe(2);
  });

  it("marks a channel whose feed is 404 as gone and stops polling it", async () => {
    const net = network();
    const h = harness({ fetchFn: net.fetchFn });
    net.feeds.set(CH, new Response("gone", { status: 404 }));
    await store().addChannels([CH], "manual", NOW);
    await runTick(env, h.deps, NOW);
    expect((await store().stats(NOW)).precompute.gone).toBe(1);
    expect(await store().dueFeedPolls(NOW + 10 * DAY, 10)).toEqual([]);
  });

  it("backs off a channel whose feed errors, without queueing anything", async () => {
    const net = network();
    const h = harness({ fetchFn: net.fetchFn });
    await store().addChannels([CH], "manual", NOW);
    await runTick(env, h.deps, NOW);
    expect(await rows("SELECT video_id FROM wanted")).toEqual([]);
    expect(await store().dueFeedPolls(NOW + 60, 10)).toEqual([]);
  });

  it("generates a queued upload once its caption wait is over", async () => {
    const net = network();
    let clock = NOW;
    const h = harness({ fetchFn: net.fetchFn, now: () => clock * 1000 });
    net.feeds.set(
      CH,
      new Response(atomFeed({ id: "feedvideo01", channel: CH, publishedMs: NOW * 1000 })),
    );
    await store().addChannels([CH], "manual", NOW);
    await runTick(env, h.deps, clock);
    expect(h.llm.requests).toHaveLength(0);
    clock = NOW + 1200;
    await runTick(env, h.deps, clock);
    expect(h.llm.requests).toHaveLength(1);
    expect(await store().peek("feedvideo01", clock)).toEqual({
      status: "ok",
      title: "A Fine Title",
    });
    expect((await store().stats(clock)).wanted.feed).toBe(0);
  });

  it("requeues an upload without captions at the title row's retry time, push origin too", async () => {
    const net = network();
    let clock = NOW;
    const youtube = fakeYouTube({ track: null });
    const h = harness({ fetchFn: net.fetchFn, youtube, now: () => clock * 1000 });
    await store().enqueueVideos([{ videoId: "pushvideo01", notBefore: NOW }], "push", NOW, {
      perDay: 10,
      wantedMax: 10,
    });
    await runTick(env, h.deps, clock);
    expect(await store().peek("pushvideo01", clock)).toMatchObject({ reason: "no_transcript" });
    expect(await rows("SELECT origin, not_before, leased_until FROM wanted")).toEqual([
      { origin: "push", not_before: NOW + 15 * 60, leased_until: 0 },
    ]);
    clock = NOW + 15 * 60;
    await runTick(env, h.deps, clock);
    expect(youtube.calls.filter((c) => c === "player")).toHaveLength(2);
  });
});

describe("tick: Google subscriptions", () => {
  const seal7 = (text: string) => seal(KEY_B64, text);
  const withGoogle = { ...env, ...GOOGLE };

  it("pulls a due token's subscriptions into the shared list", async () => {
    const net = network();
    net.google.token = () => Response.json({ access_token: "at" });
    net.google.subscriptions = () => subscriptions([CH, CH2]);
    const h = harness({ fetchFn: net.fetchFn });
    await store().saveGoogleToken({
      id: "g1",
      enc: await seal7("refresh-1"),
      manageHash: "mh",
      now: NOW - 2 * DAY,
    });
    await runTick(withGoogle, h.deps, NOW);

    expect(await rows("SELECT channel_id, source FROM channels ORDER BY 1")).toEqual([
      { channel_id: CH, source: "api" },
      { channel_id: CH2, source: "api" },
    ]);
    const refresh = net.seen.find((s) => s.url === "https://oauth2.googleapis.com/token");
    expect(new URLSearchParams(refresh?.body).get("refresh_token")).toBe("refresh-1");
    expect(await rows("SELECT fails, last_pull_at, last_ok_at FROM google_tokens")).toEqual([
      { fails: 0, last_pull_at: hour(NOW), last_ok_at: hour(NOW) },
    ]);
    await runTick(withGoogle, h.deps, NOW + 60);
    expect(net.seen.filter((s) => s.url === "https://oauth2.googleapis.com/token")).toHaveLength(1);
  });

  it("deletes a token Google no longer honours (invalid_grant)", async () => {
    const net = network();
    net.google.token = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const h = harness({ fetchFn: net.fetchFn });
    await store().saveGoogleToken({
      id: "g1",
      enc: await seal7("refresh-1"),
      manageHash: "mh",
      now: NOW - 2 * DAY,
    });
    await runTick(withGoogle, h.deps, NOW);
    expect(await rows("SELECT id FROM google_tokens")).toEqual([]);
    expect((await store().stats(NOW)).precompute.channels).toEqual({ manual: 0, api: 0 });
  });

  it("counts a failed pull and tries again the next day", async () => {
    const net = network();
    net.google.token = () => new Response("{}", { status: 500 });
    let clock = NOW;
    const h = harness({ fetchFn: net.fetchFn, now: () => clock * 1000 });
    await store().saveGoogleToken({
      id: "g1",
      enc: await seal7("refresh-1"),
      manageHash: "mh",
      now: NOW - 2 * DAY,
    });
    await runTick(withGoogle, h.deps, clock);
    expect(await rows("SELECT fails FROM google_tokens")).toEqual([{ fails: 1 }]);
    clock = NOW + 60;
    await runTick(withGoogle, h.deps, clock);
    expect(await rows("SELECT fails FROM google_tokens")).toEqual([{ fails: 1 }]);
    for (let day = 1; day <= 13; day++) {
      clock = NOW + day * (DAY + 1);
      await runTick(withGoogle, h.deps, clock);
    }
    expect(await rows("SELECT id FROM google_tokens")).toEqual([]);
  });

  it("does nothing without the Google secrets", async () => {
    const net = network();
    const h = harness({ fetchFn: net.fetchFn });
    await store().saveGoogleToken({
      id: "g1",
      enc: await seal7("refresh-1"),
      manageHash: "mh",
      now: NOW - 2 * DAY,
    });
    await runTick(env, h.deps, NOW);
    expect(net.seen.filter((s) => s.url.includes("google"))).toEqual([]);
  });
});

describe("tick: failures", () => {
  it("still runs the server batch when the precompute tick throws, and logs only the message", async () => {
    const errors: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (line: unknown) => {
      if (String(line).includes("precompute.tick")) throw new Error("log sink down");
    };
    console.error = (line: unknown) => errors.push(String(line));
    try {
      const net = network();
      const h = harness({ fetchFn: net.fetchFn });
      await store().addChannels([CH], "manual", NOW);
      await store().enqueueWanted(["ondvideo001"], "ondemand", 0, NOW);
      await runTick(env, h.deps, NOW);
      expect(await store().peek("ondvideo001", NOW)).toEqual({
        status: "ok",
        title: "A Fine Title",
      });
    } finally {
      console.log = log;
      console.error = error;
    }
    expect(errors).toHaveLength(1);
    expect(JSON.parse(errors[0] ?? "{}")).toEqual({
      evt: "precompute_tick_failed",
      message: "log sink down",
    });
  });

  it("names an unknown failure without leaking it", async () => {
    const errors: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (line: unknown) => {
      if (String(line).includes("precompute.tick")) throw "plain string";
    };
    console.error = (line: unknown) => errors.push(String(line));
    try {
      const h = harness({ fetchFn: network().fetchFn });
      await store().addChannels([CH], "manual", NOW);
      await runTick(env, h.deps, NOW);
    } finally {
      console.log = log;
      console.error = error;
    }
    expect(JSON.parse(errors[0] ?? "{}")).toMatchObject({ message: "unknown" });
  });
});

describe("tick: logging", () => {
  it("logs one line with the counts when something happened, and nothing when quiet", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => lines.push(String(line));
    try {
      const net = network();
      const h = harness({ fetchFn: net.fetchFn });
      await runTick(env, h.deps, NOW);
      expect(lines.filter((l) => l.includes("precompute.tick"))).toEqual([]);
      await store().addChannels([CH], "manual", NOW);
      await runTick(env, h.deps, NOW);
    } finally {
      console.log = original;
    }
    const tick = lines.filter((l) => l.includes("precompute.tick"));
    expect(tick).toHaveLength(1);
    expect(JSON.parse(tick[0] ?? "{}")).toMatchObject({
      event: "precompute.tick",
      hubRequested: 1,
    });
    expect(lines.join("\n")).not.toContain(CH);
  });
});

// ------------------------------------------------------------------ Google sign-in flow

describe("Google sign-in", () => {
  it("runs start, callback and disconnect, keeping only a sealed token", async () => {
    const net = network();
    net.google.token = () => Response.json({ access_token: "at", refresh_token: "rt-secret" });
    net.google.subscriptions = () => subscriptions([CH, CH2]);
    const h = harness({ fetchFn: net.fetchFn });
    const t = await newToken("friend", "reader");

    const start = await call(h.deps, form({ token: t.token }, "/connect/google/start"), GOOGLE);
    expect(start.res.status).toBe(302);
    const location = new URL(start.res.headers.get("location") ?? "");
    expect(location.origin).toBe("https://accounts.google.com");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/connect/google/callback`);
    const state = location.searchParams.get("state") ?? "";

    const done = await call(
      h.deps,
      get(`/connect/google/callback?code=abc&state=${state}`),
      GOOGLE,
    );
    expect(done.res.status).toBe(200);
    const page = await done.res.text();
    const manage = /<code class="code">([^<]+)<\/code>/.exec(page)?.[1] ?? "";
    expect(manage.length).toBeGreaterThan(20);
    expect(await rows("SELECT channel_id, source FROM channels ORDER BY 1")).toEqual([
      { channel_id: CH, source: "api" },
      { channel_id: CH2, source: "api" },
    ]);

    const stored = await dumpStore();
    expect(stored).not.toContain("rt-secret");
    expect(stored).not.toContain(manage);
    expect((await store().stats(NOW)).precompute.googleTokens).toBe(1);

    const gone = await call(h.deps, form({ code: manage }, "/connect/google/disconnect"), GOOGLE);
    expect(gone.res.status).toBe(200);
    expect((await store().stats(NOW)).precompute.googleTokens).toBe(0);
    expect(net.seen.some((s) => s.url.includes("/revoke") && s.body.includes("rt-secret"))).toBe(
      true,
    );
    // The channels it added stay: the list is shared and holds no link to the person.
    expect((await store().stats(NOW)).precompute.channels.api).toBe(2);
  });

  it("refuses a callback with a forged state and sign-in without an invite", async () => {
    const h = harness();
    const forged = await call(
      h.deps,
      get("/connect/google/callback?code=abc&state=1.abcdefgh." + "0".repeat(64)),
      GOOGLE,
    );
    expect(forged.res.status).toBe(400);
    const noInvite = await call(
      h.deps,
      form({ token: "rt_wrong" }, "/connect/google/start"),
      GOOGLE,
    );
    expect(noInvite.res.status).toBe(403);
    expect((await call(h.deps, form({ token: "x" }, "/connect/google/start"))).res.status).toBe(
      404,
    );
  });
});

// ------------------------------------------------------------------ stats

describe("admin stats", () => {
  it("reports channels by source, live hub leases, gone channels, tokens and today's queueing", async () => {
    await store().addChannels([CH, CH2], "manual", NOW);
    await store().addChannels([CH3], "api", NOW);
    await store().markHubVerified(CH, NOW + DAY);
    await store().markHubVerified(CH2, NOW - 1);
    await store().markHubGone(CH3);
    await store().saveGoogleToken({ id: "g1", enc: "e", manageHash: "m", now: NOW });
    await store().enqueueVideos([{ videoId: "statvideo01", notBefore: NOW }], "feed", NOW, {
      perDay: 5,
      wantedMax: 10,
    });
    expect((await store().stats(NOW)).precompute).toEqual({
      channels: { manual: 2, api: 1 },
      hubLive: 1,
      gone: 1,
      googleTokens: 1,
      googleFailing: 0,
      googleOldestOkAt: Math.floor(NOW / 3600) * 3600,
      queuedToday: 1,
    });
  });

  it("is served by /admin/api/stats", async () => {
    await store().addChannels([CH], "manual", NOW);
    const { res } = await call(harness().deps, get("/admin/api/stats", "admin-secret"), {
      ADMIN_TOKEN: "admin-secret",
    });
    expect(
      ((await res.json()) as { precompute: { channels: unknown } }).precompute.channels,
    ).toEqual({
      manual: 1,
      api: 0,
    });
  });
});

export type { Deps };
