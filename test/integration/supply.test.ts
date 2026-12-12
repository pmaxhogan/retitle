import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { checkEligibility } from "../../src/youtube/eligibility.ts";
import { fakeLlm, fakeYouTube } from "../unit/core/fakes.ts";
import { call, dumpStore, get, harness, newToken, NOW, send, store } from "./helpers.ts";

const ID = "dQw4w9WgXcQ";
const OTHER = "9bZkp7q19f0";

/** What the server answers need for (or hands to a fetcher) is the only thing a supply is used for. */
const wantedIds = [ID, OTHER, "aaaaaaaaaaa"];

const want = () => store().enqueueWanted(wantedIds, "feed", 0, NOW);

beforeEach(async () => {
  await reset();
});

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

const video = (over: Record<string, unknown> = {}) => ({
  title: "Original Title",
  author: "A Channel",
  channelId: "UC123",
  lengthSeconds: 600,
  viewCount: 1000,
  keywords: ["one"],
  shortDescription: "About things.",
  isLive: false,
  isLiveContent: false,
  isUpcoming: false,
  isPrivate: false,
  isCrawlable: true,
  ...over,
});

const supply = (over: Record<string, unknown> = {}) => ({
  video: video(),
  track: { languageCode: "en", kind: "asr" },
  segments: [
    [0, "hello there"],
    [1500, "general kenobi"],
  ],
  ...over,
});

const post = (videoId: string, token: string | undefined, payload: unknown = supply()) =>
  send("POST", "/v1/titles", { videoId, supply: payload }, token);

describe("supplying a transcript", () => {
  beforeEach(async () => {
    await want();
  });

  it("is ignored for a video the server is not waiting for: a plain generate request", async () => {
    const h = harness();
    const t = await newToken("phone", "supplier");
    const other = "bbbbbbbbbbb";
    const { res, settled } = await call(
      h.deps,
      post(other, t.token, supply({ video: video({ title: "Lies" }) })),
    );
    expect(await body(res)).toEqual({ status: "ok", title: "A Fine Title" });
    await settled();
    // The server read YouTube itself and used its own details, not the supplied ones.
    expect(h.youtube.calls).toContain("player");
    expect(h.llm.requests[0]?.req).not.toMatchObject({ originalTitle: "Lies" });
    expect((await store().stats(NOW)).titles.source).toEqual({ server: 1, supplied: 0 });
  });

  it("counts a ignored supply against the generation limits, not the supply limits", async () => {
    const h = harness();
    const t = await newToken("phone", "supplier");
    const env = { GEN_PER_TOKEN_PER_MIN: "1", SUPPLY_PER_TOKEN_PER_MIN: "100" };
    expect((await call(h.deps, post("bbbbbbbbbbb", t.token), env)).res.status).toBe(200);
    expect((await call(h.deps, post("ccccccccccc", t.token), env)).res.status).toBe(429);
  });

  it("generates from supplied data without reading YouTube, and stores it as supplied", async () => {
    const h = harness();
    const t = await newToken("phone", "supplier");
    const { res, settled } = await call(h.deps, post(ID, t.token));
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ status: "ok", title: "A Fine Title" });
    await settled();

    // The server asked DeArrow but never YouTube's player or transcript endpoints.
    expect(h.dearrow.calls).toHaveLength(1);
    expect(h.youtube.calls).not.toContain("player");
    expect(h.youtube.calls).not.toContain("transcript");
    expect(h.llm.requests[0]?.req).toMatchObject({
      originalTitle: "Original Title",
      channel: "A Channel",
      lengthSeconds: 600,
    });

    const stats = await store().stats(NOW);
    expect(stats.titles).toMatchObject({ ok: 1, source: { server: 0, supplied: 1 } });
    const row = await runInDurableObject(store(), (_i, s) =>
      s.storage.sql.exec("SELECT source, prompt_version FROM titles WHERE video_id = ?", ID).one(),
    );
    expect(row).toEqual({ source: "supplied", prompt_version: 7 });
  });

  it("serves the stored title to later lookups and later requests", async () => {
    const h = harness();
    const t = await newToken("phone", "supplier");
    await (await call(h.deps, post(ID, t.token))).settled();
    const again = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(await body(again.res)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(h.llm.requests).toHaveLength(1);
    const resupply = await call(h.deps, post(ID, t.token));
    expect(await body(resupply.res)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(h.llm.requests).toHaveLength(1);
  });

  it("lets a fetcher supply too", async () => {
    const h = harness();
    const t = await newToken("home", "fetcher");
    expect((await call(h.deps, post(ID, t.token))).res.status).toBe(200);
  });

  it("refuses readers and public callers with 403, and missing or bad tokens with 401", async () => {
    const h = harness();
    const reader = await newToken("r", "reader");
    for (const [token, env, status] of [
      [reader.token, {}, 403],
      [undefined, { PUBLIC_MODE: "true" }, 403],
      [reader.token, { PUBLIC_MODE: "true" }, 403],
      [undefined, {}, 401],
      ["rt_unknown", {}, 401],
      ["rt_unknown", { PUBLIC_MODE: "true" }, 401],
    ] as const) {
      const { res } = await call(h.deps, post(ID, token), env);
      expect(res.status, `${token ?? "none"} ${JSON.stringify(env)}`).toBe(status);
      if (status === 403) expect(await body(res)).toEqual({ error: "supply_not_allowed" });
    }
    expect(h.llm.requests).toHaveLength(0);
    expect((await store().stats(NOW)).titles.pending).toBe(0);
  });

  it("completes a video the server could not read, and clears it from the queue", async () => {
    const h = harness({ youtube: fakeYouTube({ player: { kind: "bot_check" } }) });
    const t = await newToken("phone", "supplier");
    await store().purge(ID);
    const need = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(await body(need.res)).toEqual({ status: "need", retryAfter: NOW + 300 });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(1);

    // The breaker is open and stays open: a supply does not need YouTube.
    const supplied = await call(h.deps, post(ID, t.token));
    expect(await body(supplied.res)).toEqual({ status: "ok", title: "A Fine Title" });
    const stats = await store().stats(NOW);
    expect(stats.wanted.ondemand).toBe(0);
    expect(stats.breaker.open).toBe(true);
    const lookup = await call(h.deps, get("/v1/titles/abcd", t.token));
    expect(lookup.res.status).toBe(200);
  });

  it("stops for a community title, like the server path", async () => {
    const h = harness({
      fetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 3 }] } })),
        ),
    });
    const t = await newToken();
    const { res } = await call(h.deps, post(ID, t.token));
    expect(await body(res)).toEqual({
      status: "none",
      reason: "community",
      retryAfter: NOW + 86400,
    });
    expect(h.llm.requests).toHaveLength(0);
  });

  it("does not generate when DeArrow cannot be reached", async () => {
    const h = harness({ fetchFn: () => Promise.reject(new Error("offline")) });
    const t = await newToken();
    const { res } = await call(h.deps, post(ID, t.token));
    expect(await body(res)).toMatchObject({ status: "none", reason: "failed" });
    expect(h.llm.requests).toHaveLength(0);
  });

  it("keeps a supplier's unavailable report for an hour and keeps the video queued", async () => {
    const t = await newToken();
    const { res } = await call(harness().deps, post(ID, t.token, { unavailable: true }));
    expect(await body(res)).toEqual({
      status: "none",
      reason: "ineligible",
      retryAfter: NOW + 3600,
    });
    expect((await store().stats(NOW)).wanted.feed).toBe(3);
    // A fetcher confirms it: the normal ineligible handling, and the queue entry is gone.
    const fetcher = await newToken("home", "fetcher");
    const confirmed = await call(harness().deps, post(ID, fetcher.token, { unavailable: true }));
    expect(await body(confirmed.res)).toEqual({
      status: "none",
      reason: "ineligible",
      retryAfter: NOW + 7 * 86400,
    });
    expect((await store().stats(NOW)).wanted.feed).toBe(2);
  });

  it("takes a fetcher's unavailable report as final at once", async () => {
    const fetcher = await newToken("home", "fetcher");
    const { res } = await call(harness().deps, post(ID, fetcher.token, { unavailable: true }));
    expect(await body(res)).toEqual({
      status: "none",
      reason: "ineligible",
      retryAfter: NOW + 7 * 86400,
    });
    expect((await store().stats(NOW)).wanted.feed).toBe(2);
  });

  describe("Shorts", () => {
    const real = () => harness({ youtube: { ...fakeYouTube(), checkEligibility } });
    const short = (over: Record<string, unknown> = {}) =>
      supply({ video: video({ lengthSeconds: 60, ...over }) });

    it("keeps a phone's short video of unknown shape for an hour and leaves it queued", async () => {
      const h = real();
      const phone = await newToken();
      const first = await call(h.deps, post(ID, phone.token, short()));
      expect(await body(first.res)).toEqual({
        status: "none",
        reason: "ineligible",
        retryAfter: NOW + 3600,
      });
      expect(h.llm.requests).toHaveLength(0);
      expect((await store().stats(NOW)).wanted.feed).toBe(3);
      // The fetcher sees the shape: a Short is refused for good and leaves the queue.
      const fetcher = await newToken("home", "fetcher");
      const settled = await call(
        h.deps,
        post(ID, fetcher.token, supply({ video: video({ lengthSeconds: 60, isShort: true }) })),
      );
      expect(await body(settled.res)).toEqual({
        status: "none",
        reason: "ineligible",
        retryAfter: NOW + 30 * 86400,
      });
      expect(h.llm.requests).toHaveLength(0);
      expect((await store().stats(NOW)).wanted.feed).toBe(2);
    });

    it("titles a short video the fetcher saw to be wide", async () => {
      const h = real();
      const fetcher = await newToken("home", "fetcher");
      const { res } = await call(h.deps, post(ID, fetcher.token, short({ isShort: false })));
      expect(await body(res)).toMatchObject({ status: "ok", title: "A Fine Title" });
      expect(h.llm.requests).toHaveLength(1);
    });

    it("takes a fetcher's short video of unknown shape as refused for a day", async () => {
      const h = real();
      const fetcher = await newToken("home", "fetcher");
      const { res } = await call(h.deps, post(ID, fetcher.token, short()));
      expect(await body(res)).toEqual({
        status: "none",
        reason: "ineligible",
        retryAfter: NOW + 86400,
      });
      expect((await store().stats(NOW)).wanted.feed).toBe(2);
    });

    it("takes a phone's word that a video is a Short", async () => {
      const h = real();
      const phone = await newToken();
      const { res } = await call(h.deps, post(ID, phone.token, short({ isShort: true })));
      expect(await body(res)).toEqual({
        status: "none",
        reason: "ineligible",
        retryAfter: NOW + 30 * 86400,
      });
      expect((await store().stats(NOW)).wanted.feed).toBe(2);
    });

    it("titles a longer video whether or not the supplier named its shape", async () => {
      const h = real();
      const phone = await newToken();
      const { res } = await call(h.deps, post(ID, phone.token));
      expect(await body(res)).toMatchObject({ status: "ok" });
    });
  });

  describe("a supply with no caption track", () => {
    const noTrack = () => harness({ youtube: fakeYouTube({ track: null }) });
    const trackless = () => supply({ track: null, segments: [] });

    it("is only a hint from a phone: look again soon, the video stays queued for a fetcher", async () => {
      const h = noTrack();
      const phone = await newToken();
      const first = await call(h.deps, post(OTHER, phone.token, trackless()));
      expect(first.res.status).toBe(202);
      expect(await body(first.res)).toEqual({ status: "pending", retryAfter: NOW + 120 });
      expect(h.llm.requests).toHaveLength(0);
      expect((await store().stats(NOW)).wanted.feed).toBe(3);
      // Until someone confirms it, the phone's own answer is what a lookup gets.
      expect(await store().peek(OTHER, NOW)).toEqual({
        status: "none",
        reason: "no_transcript",
        retryAfter: NOW + 3600,
      });
      const again = await call(h.deps, post(OTHER, phone.token, trackless()));
      expect(await body(again.res)).toMatchObject({ status: "none", reason: "no_transcript" });

      // The fetcher reads the track list as the server does, finds the track and supplies it.
      const fetcher = await newToken("home", "fetcher");
      const settled = await call(harness().deps, post(OTHER, fetcher.token));
      expect(await body(settled.res)).toMatchObject({ status: "ok", title: "A Fine Title" });
      expect((await store().stats(NOW)).wanted.feed).toBe(2);
      expect(await store().peek(OTHER, NOW)).toMatchObject({ status: "ok" });
    });

    it("is final from a fetcher", async () => {
      const h = noTrack();
      const fetcher = await newToken("home", "fetcher");
      const { res } = await call(h.deps, post(OTHER, fetcher.token, trackless()));
      expect(await body(res)).toEqual({
        status: "none",
        reason: "no_transcript",
        retryAfter: NOW + 900,
      });
    });

    it("leaves a phone's empty track as it was: that is not about the track list", async () => {
      const h = harness();
      const phone = await newToken();
      const { res } = await call(h.deps, post(OTHER, phone.token, supply({ segments: [] })));
      expect(res.status).toBe(200);
      expect(await body(res)).toEqual({
        status: "none",
        reason: "no_transcript",
        retryAfter: NOW + 900,
      });
    });
  });

  it("maps an ineligible video, including isCrawlable false", async () => {
    const t = await newToken();

    const live = harness({
      youtube: fakeYouTube({
        eligibility: { eligible: false, reason: "live", retryAfterSec: 3600 },
      }),
    });
    const ineligible = await call(
      live.deps,
      post("aaaaaaaaaaa", t.token, supply({ video: video({ isLive: true }) })),
    );
    expect(await body(ineligible.res)).toEqual({
      status: "none",
      reason: "ineligible",
      retryAfter: NOW + 3600,
    });
  });

  it("applies the real eligibility rules: isCrawlable false is an unlisted video, cached", async () => {
    const youtube = { ...fakeYouTube(), checkEligibility };
    const h = harness({ youtube });
    const t = await newToken();
    const first = await call(
      h.deps,
      post(ID, t.token, supply({ video: video({ isCrawlable: false }) })),
    );
    expect(await body(first.res)).toEqual({
      status: "none",
      reason: "ineligible",
      retryAfter: NOW + 7 * 86400,
    });
    expect(h.llm.requests).toHaveLength(0);
    expect(await store().peek(ID, NOW)).toMatchObject({ status: "none", reason: "ineligible" });
    // Cached: a plain request now gets the stored answer without any work.
    const again = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(await body(again.res)).toMatchObject({ status: "none", reason: "ineligible" });
  });

  it("applies the music rule to the supplied music type", async () => {
    const youtube = { ...fakeYouTube(), checkEligibility };
    const h = harness({ youtube });
    const t = await newToken();
    const music = supply({ video: video({ musicVideoType: "MUSIC_VIDEO_TYPE_OMV" }) });
    expect(await body((await call(h.deps, post(ID, t.token, music))).res)).toMatchObject({
      status: "none",
      reason: "ineligible",
    });
    const plain = await call(h.deps, post(OTHER, t.token));
    expect(await body(plain.res)).toMatchObject({ status: "ok" });
  });

  it("treats a thin transcript as declined and a model failure as failed", async () => {
    const t = await newToken();
    const thin = harness({
      youtube: fakeYouTube({ text: { text: "um", speechChars: 3, sampled: false } }),
    });
    expect(await body((await call(thin.deps, post(ID, t.token))).res)).toMatchObject({
      status: "none",
      reason: "declined",
    });
    const failing = harness({ llm: fakeLlm({ kind: "error", message: "down" }) });
    expect(await body((await call(failing.deps, post(OTHER, t.token))).res)).toMatchObject({
      status: "none",
      reason: "failed",
    });
  });

  it("finishes the row when the pipeline throws", async () => {
    const youtube = fakeYouTube();
    youtube.checkEligibility = () => {
      throw new Error("exploded");
    };
    const h = harness({ youtube });
    const t = await newToken();
    const { res } = await call(h.deps, post(ID, t.token));
    expect(await body(res)).toMatchObject({ status: "none", reason: "failed" });
    expect((await store().stats(NOW)).titles.pending).toBe(0);
  });

  it("limits supplies per token with 429, apart from generation limits", async () => {
    const h = harness();
    const t = await newToken();
    const env = { SUPPLY_PER_TOKEN_PER_MIN: "1", GEN_PER_TOKEN_PER_MIN: "0" };
    expect((await call(h.deps, post(ID, t.token), env)).res.status).toBe(200);
    const second = await call(h.deps, post(OTHER, t.token), env);
    expect(second.res.status).toBe(429);
    expect(second.res.headers.get("retry-after")).toBe(String(60 - (NOW % 60)));
  });

  it("pauses (503) when the daily budget is spent", async () => {
    const h = harness();
    const t = await newToken();
    const { res } = await call(h.deps, post(ID, t.token), { DAILY_GEN_BUDGET: "0" });
    expect(res.status).toBe(503);
  });

  it("lets a second supply for the same video wait for the first", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const llm = fakeLlm();
    const original = llm.generateTitle.bind(llm);
    llm.generateTitle = async (...args) => {
      await gate;
      return original(...args);
    };
    const h = harness({
      llm,
      timing: { generateWaitMs: 40, inflightWaitMs: 400, inflightPollMs: 10 },
    });
    const t = await newToken();
    const first = await call(h.deps, post(ID, t.token));
    expect(first.res.status).toBe(202);
    setTimeout(release, 60);
    const second = await call(h.deps, post(ID, t.token));
    expect(await body(second.res)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(llm.requests).toHaveLength(1);
    await first.settled();
  });

  it("keeps the transcript and the supplier's details out of storage", async () => {
    const h = harness();
    const t = await newToken("phone", "supplier");
    await (
      await call(
        h.deps,
        send("POST", "/v1/titles", { videoId: ID, supply: supply() }, t.token, {
          "cf-connecting-ip": "203.0.113.9",
        }),
      )
    ).settled();
    const dump = await dumpStore();
    expect(dump).not.toContain("general kenobi");
    expect(dump).not.toContain("About things.");
    expect(dump).not.toContain("203.0.113.9");
    expect(dump).not.toContain(t.token);
  });
});

describe("supply request validation", () => {
  it("answers 400 bad_supply for malformed supplies, before touching the store", async () => {
    const h = harness();
    const t = await newToken();
    const cases = [
      null,
      "text",
      {},
      { unavailable: true, video: video() },
      supply({ video: video({ title: 5 }) }),
      supply({ track: { languageCode: "en", kind: "auto" } }),
      supply({ segments: [[0, 5]] }),
      supply({ segments: [["0", "x"]] }),
      supply({ track: null }),
      supply({ video: video({ lengthSeconds: -1 }) }),
      supply({ video: video({ isCrawlable: undefined }) }),
      supply({ video: video({ isCrawlable: null }) }),
    ];
    for (const payload of cases) {
      const { res } = await call(h.deps, post(ID, t.token, payload));
      expect(res.status, JSON.stringify(payload)?.slice(0, 50)).toBe(400);
      expect(await body(res)).toEqual({ error: "bad_supply" });
    }
    expect((await store().stats(NOW)).today.generations).toBe(0);
    expect(h.dearrow.calls).toHaveLength(0);
  });

  it("checks the video id first", async () => {
    const h = harness();
    const t = await newToken();
    const { res } = await call(h.deps, post("short", t.token));
    expect(res.status).toBe(400);
    expect(await body(res)).toEqual({ error: "bad_video_id" });
  });

  it("refuses a body over 2 MB with 413, whoever sends it", async () => {
    const h = harness();
    const t = await newToken();
    const big = supply({ segments: Array.from({ length: 60_000 }, (_, i) => [i, "x".repeat(40)]) });
    const { res } = await call(h.deps, post(ID, t.token, big));
    expect(res.status).toBe(413);
    expect(await body(res)).toEqual({ error: "too_large" });
    const anonymous = await call(h.deps, post(ID, undefined, big));
    expect(anonymous.res.status).toBe(413);
  });

  it("accepts a long supply under the limit", async () => {
    const h = harness();
    const t = await newToken();
    const long = supply({
      segments: Array.from({ length: 12_000 }, (_, i) => [i * 100, "words here"]),
    });
    const { res } = await call(h.deps, post(ID, t.token, long));
    expect(res.status).toBe(200);
  });

  it("still limits a plain request to a small body", async () => {
    const h = harness();
    const t = await newToken();
    const { res } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID, pad: "y".repeat(2000) }, t.token),
    );
    expect(res.status).toBe(400);
    expect(await body(res)).toEqual({ error: "bad_request" });
  });
});

describe("GET /v1/wanted", () => {
  it("is for fetcher tokens only", async () => {
    const h = harness();
    const reader = await newToken("r", "reader");
    const supplier = await newToken("s", "supplier");
    expect((await call(h.deps, get("/v1/wanted"))).res.status).toBe(401);
    expect((await call(h.deps, get("/v1/wanted", "rt_unknown"))).res.status).toBe(401);
    expect((await call(h.deps, get("/v1/wanted"), { PUBLIC_MODE: "true" })).res.status).toBe(401);
    for (const t of [reader, supplier]) {
      const { res } = await call(h.deps, get("/v1/wanted", t.token));
      expect(res.status).toBe(403);
      expect(await body(res)).toEqual({ error: "forbidden" });
    }
    expect((await call(h.deps, send("POST", "/v1/wanted"))).res.status).toBe(405);
  });

  it("hands out queued videos once, and says when to come back when there are none", async () => {
    const h = harness();
    const fetcher = await newToken("home", "fetcher");
    const empty = await call(h.deps, get("/v1/wanted", fetcher.token));
    expect(await body(empty.res)).toEqual({ videos: [], retryAfter: NOW + 60 });

    await store().enqueueWanted([ID, OTHER], "feed", 0, NOW);
    const first = await call(h.deps, get("/v1/wanted?limit=1", fetcher.token));
    const got = (await body(first.res)) as { videos: string[]; retryAfter: number };
    expect(got.videos).toHaveLength(1);
    expect(got.retryAfter).toBe(NOW);
    const second = await call(h.deps, get("/v1/wanted", fetcher.token));
    const rest = (await body(second.res)) as { videos: string[] };
    expect(rest.videos).toHaveLength(1);
    expect(rest.videos[0]).not.toBe(got.videos[0]);
    expect(first.res.headers.get("cache-control")).toBe("no-store");
  });

  it("reads the limit as 1 to 20, defaulting to 5", async () => {
    const h = harness();
    const fetcher = await newToken("home", "fetcher");
    const ids = Array.from({ length: 60 }, (_, i) => `w${String(i).padStart(10, "0")}`);
    await store().enqueueWanted(ids, "feed", 0, NOW);
    const count = async (query: string) =>
      (
        (await body((await call(h.deps, get(`/v1/wanted${query}`, fetcher.token))).res)) as {
          videos: string[];
        }
      ).videos.length;
    expect(await count("")).toBe(5);
    expect(await count("?limit=abc")).toBe(5);
    expect(await count("?limit=0")).toBe(5);
    expect(await count("?limit=2")).toBe(2);
    expect(await count("?limit=99")).toBe(20);
  });

  it("closes the loop: need, head start, lease, supply, done", async () => {
    let clock = NOW;
    const h = harness({
      youtube: fakeYouTube({ player: { kind: "bot_check" } }),
      now: () => clock * 1000,
    });
    const phone = await newToken("phone", "supplier");
    const reader = await newToken("tv", "reader");
    const fetcher = await newToken("home", "fetcher");
    // A phone that can supply gets two minutes to do it; a reader cannot, so its video is due at once.
    await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, phone.token));
    await call(h.deps, send("POST", "/v1/titles", { videoId: OTHER }, reader.token));
    const leasedAt = async (at: number) => {
      clock = at;
      const { res } = await call(h.deps, get("/v1/wanted", fetcher.token));
      return ((await body(res)) as { videos: string[] }).videos;
    };
    expect(await leasedAt(NOW)).toEqual([OTHER]);
    expect(await leasedAt(NOW + 119)).toEqual([]);
    expect(await leasedAt(NOW + 120)).toEqual([ID]);

    const done = await call(h.deps, post(ID, fetcher.token));
    expect(await body(done.res)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(await leasedAt(NOW + 121)).toEqual([]);
  });
});
