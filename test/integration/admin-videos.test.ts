import { reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearAccessCache, type Jwk } from "../../src/api/access.ts";
import { runTick, TICK_BATCH } from "../../src/api/tick.ts";
import { PENDING_RETRY_SEC } from "../../src/api/respond.ts";
import type { LlmStep, PipelineOutcome, RunRecord } from "../../src/types.ts";
import { base64Url } from "../../src/util/hash.ts";
import { checkEligibility } from "../../src/youtube/eligibility.ts";
import { dearrowFetch, fakeLlm, fakeYouTube, PROVIDER, videoInfo } from "../unit/core/fakes.ts";
import {
  call,
  DAY_START,
  dumpStore,
  env,
  get,
  harness,
  newToken,
  NOW,
  send,
  store,
} from "./helpers.ts";

const ID = "dQw4w9WgXcQ";
const ID2 = "9bZkp7q19f0";
const ID3 = "aaaaaaaaaaa";
const ADMIN = "test-admin-token";
const TEAM = "acme.cloudflareaccess.com";
const AUD = "app-aud-tag";
const DAY = 86400;

beforeEach(async () => {
  await reset();
  clearAccessCache();
});
afterEach(() => vi.restoreAllMocks());

// Responses are inspected loosely: each test asserts the shape it cares about.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

async function body(res: Response): Promise<Record<string, Loose>> {
  return (await res.json()) as Record<string, Loose>;
}

const asAdmin = (method: string, path: string, payload?: unknown) =>
  send(method, `/admin${path}`, payload, ADMIN);

type Harness = ReturnType<typeof harness>;

/** POST /admin/api/force, waiting for everything the request handed to waitUntil. */
async function force(h: Harness, video: unknown, envOver: Record<string, string> = {}) {
  const { res, settled } = await call(h.deps, asAdmin("POST", "/api/force", { video }), envOver);
  await settled();
  return { res, json: await body(res) };
}

async function adminGet(h: Harness, path: string) {
  const { res } = await call(h.deps, asAdmin("GET", path));
  return { res, json: await body(res) };
}

type Row = Record<string, unknown>;

function sqlRows(query: string, ...params: (string | number)[]): Promise<Row[]> {
  return runInDurableObject(store(), (_i, state) =>
    state.storage.sql.exec(query, ...params).toArray(),
  ) as Promise<Row[]>;
}

const runsOf = (videoId?: string): Promise<Row[]> =>
  videoId === undefined
    ? sqlRows("SELECT * FROM runs ORDER BY id")
    : sqlRows("SELECT * FROM runs WHERE video_id = ? ORDER BY id", videoId);

const botCheck = () => fakeYouTube({ player: { kind: "bot_check" } });

/** A YouTube fake that applies the real eligibility rules to what the player returned. */
function realRules(info = videoInfo()) {
  const youtube = fakeYouTube({ player: { kind: "ok", info, client: "web" } });
  youtube.checkEligibility = checkEligibility;
  return youtube;
}

const communityFetch: Parameters<typeof harness>[0] = {
  fetchFn: () =>
    Promise.resolve(new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 1 }] } }))),
};

// ------------------------------------------------------------------ routes, auth

/** A request with a body only when the method may carry one. */
function req(method: string, path: string, token?: string, headers: Record<string, string> = {}) {
  return send(
    method,
    `/admin${path}`,
    method === "GET" ? undefined : { video: ID },
    token,
    headers,
  );
}

const ROUTES: [string, string, number][] = [
  ["GET", "/api/usage", 200],
  ["GET", "/api/videos", 200],
  ["GET", `/api/videos/${ID}`, 404],
  ["GET", "/api/queue", 200],
  ["POST", "/api/force", 400],
  ["POST", "/api/breaker/close", 200],
];
const OTHER_METHOD: Record<string, string[]> = {
  "GET /api/usage": ["POST", "PUT", "DELETE"],
  "GET /api/videos": ["POST", "PUT", "DELETE"],
  [`GET /api/videos/${ID}`]: ["POST", "PUT", "DELETE"],
  "GET /api/queue": ["POST", "PUT", "DELETE"],
  "POST /api/force": ["GET", "PUT", "DELETE"],
  "POST /api/breaker/close": ["GET", "PUT", "DELETE"],
};

describe("new routes: authentication", () => {
  it.each(ROUTES)(
    "%s %s: 401 with no credentials or a wrong one, whatever else is wrong",
    async (method, path) => {
      const h = harness();
      for (const request of [
        send(method, `/admin${path}`, method === "POST" ? { video: ID } : undefined),
        send(method, `/admin${path}`, undefined, "wrong"),
        send(method, `/admin${path}`, undefined, `${ADMIN}x`),
      ]) {
        const { res } = await call(h.deps, request);
        expect(res.status).toBe(401);
        expect(await body(res)).toEqual({ error: "unauthorized" });
      }
      expect(h.youtube.calls).toEqual([]);
      expect(await runsOf()).toEqual([]);
    },
  );

  it.each(ROUTES)("%s %s: a client token is not an admin credential", async (method, path) => {
    const h = harness();
    const t = await newToken("phone", "fetcher");
    const { res } = await call(h.deps, req(method, path, t.token));
    expect(res.status).toBe(401);
  });

  it.each(ROUTES)("%s %s: works with the bearer secret", async (method, path, status) => {
    const h = harness();
    const { res } = await call(h.deps, asAdmin(method, path));
    expect(res.status).toBe(status);
  });

  describe("with Cloudflare Access", () => {
    const env = { ADMIN_TOKEN: "", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const enc = new TextEncoder();
    const part = (v: unknown) => base64Url(enc.encode(JSON.stringify(v)));

    async function keyPair(kid: string) {
      const pair = (await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
      return { privateKey: pair.privateKey, jwk: { kty: "RSA", kid, n: jwk.n, e: jwk.e } as Jwk };
    }

    async function mint(
      pair: Awaited<ReturnType<typeof keyPair>>,
      claims: Record<string, unknown> = {},
    ) {
      const head = part({ alg: "RS256", kid: pair.jwk.kid });
      const payload = part({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW + 600, ...claims });
      const sig = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        enc.encode(`${head}.${payload}`),
      );
      return `${head}.${payload}.${base64Url(new Uint8Array(sig))}`;
    }

    it.each(ROUTES)(
      "%s %s: accepts a valid assertion and refuses a forged one",
      async (method, path, status) => {
        const pair = await keyPair("k1");
        const stranger = await keyPair("k1");
        const h = harness({ jwks: () => Promise.resolve([pair.jwk]) });
        const withJwt = (token: string) =>
          send(method, `/admin${path}`, method === "POST" ? {} : undefined, undefined, {
            "cf-access-jwt-assertion": token,
          });
        expect((await call(h.deps, withJwt(await mint(pair)), env)).res.status).toBe(status);
        expect((await call(h.deps, withJwt(await mint(stranger)), env)).res.status).toBe(401);
        expect(
          (await call(h.deps, withJwt(await mint(pair, { exp: NOW - 1000 })), env)).res.status,
        ).toBe(401);
        expect((await call(h.deps, send(method, `/admin${path}`), env)).res.status).toBe(401);
      },
    );

    it("a forced run started under Access is recorded like any other", async () => {
      const pair = await keyPair("k1");
      const h = harness({ jwks: () => Promise.resolve([pair.jwk]) });
      const req = send("POST", "/admin/api/force", { video: ID }, undefined, {
        "cf-access-jwt-assertion": await mint(pair),
      });
      const { res, settled } = await call(h.deps, req, env);
      await settled();
      expect(res.status).toBe(200);
      expect((await runsOf(ID))[0]).toMatchObject({ origin: "admin", outcome: "ok" });
    });
  });
});

describe("new routes: methods", () => {
  it.each(Object.entries(OTHER_METHOD))(
    "%s refuses other methods with 405 and an Allow header",
    async (route, others) => {
      const [method, path = ""] = route.split(" ");
      const h = harness();
      for (const other of others) {
        const { res } = await call(h.deps, req(other, path, ADMIN));
        expect(res.status, `${other} ${path}`).toBe(405);
        expect(res.headers.get("allow")).toBe(method);
        expect(await body(res)).toEqual({ error: "method_not_allowed" });
      }
      expect(h.youtube.calls).toEqual([]);
    },
  );
});

// ------------------------------------------------------------------ 400s and 404

describe("new routes: bad requests", () => {
  it("rejects a malformed video id in the path with 400 bad_video_id", async () => {
    const h = harness();
    for (const bad of [
      "short",
      "toolongtoolong1",
      "has space1",
      "semi;colon1",
      "%20%20%20%20%20%20%20%20%20%20%20",
      "dQw4w9WgXc%51",
    ]) {
      const { res, json } = await adminGet(h, `/api/videos/${bad}`);
      expect(res.status, bad).toBe(400);
      expect(json).toEqual({ error: "bad_video_id" });
    }
    // Further path pieces are not a video route at all.
    expect((await adminGet(h, `/api/videos/${ID}/extra`)).res.status).toBe(404);
  });

  it("rejects a paging cursor that is not one with 400 bad_cursor", async () => {
    const h = harness();
    for (const bad of ["", "abc", "123", `${NOW}.short`, `x.${ID}`, `${NOW}.${ID}.more`]) {
      const { res, json } = await adminGet(h, `/api/videos?before=${encodeURIComponent(bad)}`);
      expect(res.status, bad).toBe(400);
      expect(json).toEqual({ error: "bad_cursor" });
    }
    expect((await adminGet(h, `/api/videos?before=${NOW}.${ID}`)).res.status).toBe(200);
  });

  it("answers 404 not_found for a valid id nothing is known about", async () => {
    const h = harness();
    const { res, json } = await adminGet(h, `/api/videos/${ID}`);
    expect(res.status).toBe(404);
    expect(json).toEqual({ error: "not_found" });
  });

  it("rejects every kind of bad force body with 400 bad_video and runs nothing", async () => {
    const h = harness();
    const bad: unknown[] = [
      undefined,
      "not json at all",
      "[]",
      "null",
      "42",
      {},
      { video: null },
      { video: 5 },
      { video: ["dQw4w9WgXcQ"] },
      { video: "" },
      { video: "short" },
      { video: "dQw4w9WgXcQx" },
      { video: `https://example.com/watch?v=${ID}` },
      { video: `https://youtube.com.evil.test/watch?v=${ID}` },
      { video: "javascript:alert(1)" },
      { video: `https://www.youtube.com/watch?v=${ID}&x=${"a".repeat(600)}` },
      { videoId: ID },
      // A body over the size limit is refused whole.
      { video: ID, pad: "x".repeat(5000) },
    ];
    for (const payload of bad) {
      const { res } = await call(h.deps, asAdmin("POST", "/api/force", payload));
      expect(res.status, JSON.stringify(payload)?.slice(0, 80)).toBe(400);
      expect(await body(res)).toEqual({ error: "bad_video" });
    }
    expect(h.youtube.calls).toEqual([]);
    expect(h.dearrow.calls).toEqual([]);
    expect(await runsOf()).toEqual([]);
    expect((await store().listQueue(10)).total).toBe(0);
  });
});

// ------------------------------------------------------------------ reads

describe("read routes", () => {
  it("answers empty shapes on an empty store", async () => {
    const h = harness();
    expect((await adminGet(h, "/api/usage")).json).toEqual({ days: [], models: [] });
    expect((await adminGet(h, "/api/videos")).json).toEqual({ videos: [], total: 0, next: null });
    expect((await adminGet(h, "/api/queue")).json).toEqual({ queue: [], total: 0 });
  });

  const step: LlmStep = { provider: "workers-ai", model: "m1", round: 1, ms: 5, result: "ok" };
  function rec(title: string, channel: string): RunRecord {
    return {
      msTotal: 100,
      msRead: 40,
      msLlm: 50,
      community: "no",
      video: { title, channel, channelId: "UC1", lengthSeconds: 60, viewCount: 5 },
      transcript: { text: "words", speechChars: 300, sampled: false, language: "en", track: "asr" },
      llm: {
        provider: "workers-ai",
        model: "m1",
        attempts: 1,
        inputTokens: 10,
        outputTokens: 2,
        steps: [step],
      },
    };
  }
  async function seed(): Promise<void> {
    const outcomes: [string, PipelineOutcome, string?][] = [
      [
        ID,
        {
          kind: "ok",
          title: "Alpha 100% title",
          language: "en",
          provider: "workers-ai",
          model: "m1",
          track: "asr",
        },
      ],
      [
        ID2,
        {
          kind: "ok",
          title: "Beta under_score",
          language: "en",
          provider: "workers-ai",
          model: "m1",
          track: "asr",
        },
        "supplied",
      ],
      [ID3, { kind: "none", reason: "declined", detail: "music", retryAfterSec: 3600 }],
    ];
    let n = 0;
    for (const [videoId, outcome, source] of outcomes) {
      const now = NOW + 10 * n++;
      await store().begin({
        tokenHash: null,
        addressHash: null,
        videoId,
        now,
        publicMode: true,
        limits: {
          genPerMin: 99,
          genPerDay: 99,
          publicGenPerAddressPerDay: 99,
          ytFetchPerMin: 99,
          dailyGenBudget: 99,
          dailyHaikuUsdCap: 3,
          supplyPerMin: 99,
          supplyPerDay: 99,
          wantedMax: 99,
        },
      });
      await store().finish({
        videoId,
        outcome,
        now,
        promptVersion: 3,
        source: source === "supplied" ? "supplied" : "server",
        run: rec(`Original ${n}`, n % 2 === 0 ? "Even Chan" : "Odd Chan"),
      });
    }
  }

  it("lists videos newest first and pages with the cursor", async () => {
    await seed();
    const h = harness();
    const first = (await adminGet(h, "/api/videos?limit=2")).json;
    expect(first["total"]).toBe(3);
    expect(first["videos"].map((v: Loose) => v.videoId)).toEqual([ID3, ID2]);
    expect(first["next"]).toEqual(expect.any(String));
    expect(first["videos"][0]).toMatchObject({
      status: "none",
      reason: "declined",
      run: { originalTitle: "Original 3", channel: "Odd Chan", transcriptChars: 5 },
    });
    const second = (
      await adminGet(h, `/api/videos?limit=2&before=${encodeURIComponent(first["next"])}`)
    ).json;
    expect(second["videos"].map((v: Loose) => v.videoId)).toEqual([ID]);
    expect(second["next"]).toBeNull();
  });

  it("falls back to a default page size for a limit that is not a number", async () => {
    await seed();
    const h = harness();
    for (const limit of ["abc", "", "0", "-1x"]) {
      const { res, json } = await adminGet(h, `/api/videos?limit=${limit}`);
      expect(res.status, limit).toBe(200);
      expect(json["videos"].length, limit).toBeGreaterThan(0);
    }
    expect((await adminGet(h, "/api/videos?limit=1")).json["videos"]).toHaveLength(1);
  });

  it("filters by status, reason and source", async () => {
    await seed();
    const h = harness();
    const ids = async (query: string) =>
      (await adminGet(h, `/api/videos?${query}`)).json["videos"].map((v: Loose) => v.videoId);
    expect(await ids("status=ok")).toEqual([ID2, ID]);
    expect(await ids("status=none&reason=declined")).toEqual([ID3]);
    expect(await ids("source=supplied")).toEqual([ID2]);
    expect(await ids("status=pending")).toEqual([]);
  });

  it("searches, with a URL-encoded % or _ taken literally", async () => {
    await seed();
    const h = harness();
    const ids = async (q: string) =>
      (await adminGet(h, `/api/videos?q=${encodeURIComponent(q)}`)).json["videos"].map(
        (v: Loose) => v.videoId,
      );
    expect(await ids(ID2)).toEqual([ID2]);
    expect(await ids("alpha")).toEqual([ID]);
    expect(await ids("100%")).toEqual([ID]);
    expect(await ids("%")).toEqual([ID]);
    expect(await ids("r_s")).toEqual([ID2]);
    expect(await ids("even chan")).toEqual([ID2]);
    expect(await ids("original 3")).toEqual([ID3]);
    expect(await ids("nothing")).toEqual([]);
  });

  it("shows one video with its runs, steps and transcript", async () => {
    await seed();
    const h = harness();
    const { res, json } = await adminGet(h, `/api/videos/${ID}`);
    expect(res.status).toBe(200);
    expect(json).toMatchObject({
      videoId: ID,
      current: { status: "ok", title: "Alpha 100% title" },
      queue: null,
      runs: [
        {
          outcome: "ok",
          origin: "ondemand",
          video: { title: "Original 1", channel: "Odd Chan" },
          transcript: { text: "words", chars: 5 },
          llm: { provider: "workers-ai", steps: [step] },
          ms: { total: 100, read: 40, llm: 50 },
        },
      ],
    });
  });

  it("lists the queue in the order a fetcher is given it, and honors the limit", async () => {
    await store().enqueueWanted([ID], "feed", 0, NOW);
    await store().enqueueWanted([ID2], "ondemand", 0, NOW + 1);
    await store().enqueueWanted([ID3], "admin", 0, NOW + 2);
    const h = harness();
    const all = (await adminGet(h, "/api/queue")).json;
    expect(all["total"]).toBe(3);
    expect(all["queue"].map((q: Loose) => [q.videoId, q.origin])).toEqual([
      [ID3, "admin"],
      [ID2, "ondemand"],
      [ID, "feed"],
    ]);
    const some = (await adminGet(h, "/api/queue?limit=2")).json;
    expect(some["queue"]).toHaveLength(2);
    expect(some["total"]).toBe(3);
    expect((await adminGet(h, "/api/queue?limit=abc")).json["queue"]).toHaveLength(3);
  });

  it("reports usage per day and model, for the number of days asked", async () => {
    await seed();
    const h = harness();
    const usage = (await adminGet(h, "/api/usage?days=7")).json;
    expect(usage["days"]).toHaveLength(1);
    expect(usage["days"][0]).toMatchObject({
      day: DAY_START,
      runs: 3,
      ok: 2,
      none: 1,
      supplied: 1,
    });
    expect(usage["models"]).toMatchObject([{ provider: "workers-ai", model: "m1", runs: 3 }]);
    expect((await adminGet(h, "/api/usage?days=abc")).res.status).toBe(200);
    expect((await adminGet(h, "/api/usage")).json["days"]).toHaveLength(1);
  });

  it("adds the budget, the keep time, both days' counts and the new queue and Google fields to stats", async () => {
    await store().enqueueWanted([ID], "admin", 0, NOW);
    const h = harness();
    const stats = (await adminGet(h, "/api/stats")).json;
    expect(stats["budget"]).toBe(3000);
    expect(stats["transcriptDays"]).toBe(90);
    expect(stats["wanted"]).toEqual({ admin: 1, ondemand: 0, push: 0, feed: 0, leased: 0 });
    expect(stats["today"]).toEqual({
      generations: 0,
      haikuUsd: 0,
      reads: 0,
      supplied: { supplier: 0, fetcher: 0 },
    });
    expect(stats["yesterday"]).toEqual({
      generations: 0,
      haikuUsd: 0,
      reads: 0,
      supplied: { supplier: 0, fetcher: 0 },
    });
    expect(stats["precompute"]).toMatchObject({ googleFailing: 0, googleOldestOkAt: 0 });

    const set = await call(h.deps, asAdmin("GET", "/api/stats"), {
      DAILY_GEN_BUDGET: "77",
      TRANSCRIPT_DAYS: "30",
    });
    expect(await body(set.res)).toMatchObject({ budget: 77, transcriptDays: 30 });
    const junk = await call(h.deps, asAdmin("GET", "/api/stats"), { TRANSCRIPT_DAYS: "soon" });
    expect(await body(junk.res)).toMatchObject({ transcriptDays: 90 });
  });
});

// ------------------------------------------------------------------ force, end to end

describe("force: the server reads the video", () => {
  it("runs the whole pipeline for a new video and returns the title", async () => {
    const h = harness();
    const { res, json } = await force(h, ID);
    expect(res.status).toBe(200);
    expect(json).toEqual({
      videoId: ID,
      started: "server",
      result: { status: "ok", title: "A Fine Title" },
    });
    expect(h.dearrow.calls).toHaveLength(1);
    expect(h.youtube.calls).toContain("player");
    expect(h.llm.requests).toHaveLength(1);
    expect(await store().peek(ID, NOW)).toEqual({ status: "ok", title: "A Fine Title" });

    const [run, ...others] = await runsOf(ID);
    expect(others).toEqual([]);
    expect(run).toMatchObject({
      origin: "admin",
      source: "server",
      outcome: "ok",
      community: "no",
      title: "A Fine Title",
      original_title: "Original Title",
      channel: "A Channel",
      prompt_version: 7,
    });
    expect(String(run?.["transcript"])).toContain("hello there");
    expect((await adminGet(h, `/api/videos/${ID}`)).json["runs"][0]).toMatchObject({
      origin: "admin",
      video: { title: "Original Title" },
    });
  });

  it("replaces a stored title, keeping the earlier run", async () => {
    const first = harness();
    await call(first.deps, send("POST", "/v1/titles", { videoId: ID }), {
      PUBLIC_MODE: "true",
    }).then((c) => c.settled());
    expect(await store().peek(ID, NOW)).toEqual({ status: "ok", title: "A Fine Title" });

    const llm = fakeLlm({
      kind: "ok",
      title: "A Second Title",
      provider: "workers-ai",
      model: "m1",
      attempts: 1,
    });
    const h = harness({ llm });
    const { json } = await force(h, ID);
    expect(json["result"]).toEqual({ status: "ok", title: "A Second Title" });
    expect(await store().peek(ID, NOW)).toEqual({ status: "ok", title: "A Second Title" });
    expect(h.youtube.calls).toContain("player");
  });

  it("gives a stored 30-day decline a fresh try", async () => {
    await store().begin({
      tokenHash: null,
      addressHash: null,
      videoId: ID,
      now: NOW,
      publicMode: true,
      limits: {
        genPerMin: 9,
        genPerDay: 9,
        publicGenPerAddressPerDay: 9,
        ytFetchPerMin: 9,
        dailyGenBudget: 9,
        dailyHaikuUsdCap: 3,
        supplyPerMin: 9,
        supplyPerDay: 9,
        wantedMax: 9,
      },
    });
    await store().finish({
      videoId: ID,
      outcome: { kind: "none", reason: "declined", detail: "music", retryAfterSec: 30 * DAY },
      now: NOW,
      promptVersion: 3,
    });
    expect((await store().peek(ID, NOW))?.status).toBe("none");
    const h = harness();
    expect((await force(h, ID)).json["result"]).toEqual({ status: "ok", title: "A Fine Title" });
  });

  it("answers a thrown pipeline error like any failed run, and records it as an error", async () => {
    const youtube = fakeYouTube();
    youtube.fetchPlayer = () => Promise.reject(new Error("socket closed"));
    const h = harness({ youtube });
    const { res, json } = await force(h, ID);
    expect(res.status).toBe(200);
    expect(json["started"]).toBe("server");
    expect(json["result"]).toMatchObject({ status: "none", reason: "failed" });
    expect(await runsOf(ID)).toMatchObject([
      {
        origin: "admin",
        outcome: "error",
        reason: "failed",
        detail: "socket closed",
        original_title: null,
      },
    ]);
  });

  it("still asks DeArrow and stops for a community title, keeping nothing about the video", async () => {
    const h = harness(communityFetch);
    const { json } = await force(h, ID);
    expect(json).toMatchObject({
      videoId: ID,
      started: "server",
      result: { status: "none", reason: "community" },
    });
    expect(h.llm.requests).toHaveLength(0);
    expect(h.youtube.calls).not.toContain("transcript");
    const [run] = await runsOf(ID);
    expect(run).toMatchObject({
      origin: "admin",
      outcome: "none",
      reason: "community",
      community: "yes",
      original_title: null,
      channel: null,
      channel_id: null,
      transcript: null,
    });
    expect(JSON.stringify(await runsOf())).not.toContain("Original Title");
  });

  it("stops when DeArrow cannot be reached, keeping nothing about the video", async () => {
    const h = harness({ fetchFn: dearrowFetch(503).fetchFn });
    const { json } = await force(h, ID);
    expect(json["result"]).toMatchObject({ status: "none", reason: "failed" });
    expect(h.llm.requests).toHaveLength(0);
    expect((await runsOf(ID))[0]).toMatchObject({
      community: "unknown",
      original_title: null,
      transcript: null,
    });
  });

  it("still refuses an unlisted video, and keeps no title, channel or transcript of it", async () => {
    const youtube = realRules(videoInfo({ isCrawlable: false }));
    const h = harness({ youtube });
    const { json } = await force(h, ID);
    expect(json).toMatchObject({
      started: "server",
      result: { status: "none", reason: "ineligible" },
    });
    expect(h.llm.requests).toHaveLength(0);
    expect(youtube.calls).not.toContain("transcript");
    const [run] = await runsOf(ID);
    expect(run).toMatchObject({
      origin: "admin",
      outcome: "none",
      reason: "ineligible",
      detail: "unlisted",
      original_title: null,
      channel: null,
      channel_id: null,
      length_s: null,
      views: null,
      transcript: null,
      transcript_chars: null,
    });
    const everything = JSON.stringify(await runsOf()) + (await dumpStore());
    for (const secret of ["Original Title", "A Channel", "UC123", "hello there"]) {
      expect(everything).not.toContain(secret);
    }
    const detail = (await adminGet(h, `/api/videos/${ID}`)).json;
    expect(detail["runs"][0]).toMatchObject({ video: null, transcript: null });
  });

  it.each([
    ["private", { isPrivate: true }],
    ["live", { isLive: true }],
    ["upcoming", { isUpcoming: true }],
    ["music", { musicVideoType: "MUSIC_VIDEO_TYPE_ATV" }],
    ["too_short", { lengthSeconds: 5 }],
  ] as const)("keeps nothing about an ineligible video either: %s", async (reason, over) => {
    const h = harness({ youtube: realRules(videoInfo(over)) });
    const { json } = await force(h, ID);
    expect(json["result"]).toMatchObject({ status: "none", reason: "ineligible" });
    expect((await runsOf(ID))[0]).toMatchObject({
      detail: reason,
      original_title: null,
      transcript: null,
    });
  });

  it("keeps nothing for an unavailable video", async () => {
    const youtube = fakeYouTube({
      player: { kind: "unavailable", status: "LOGIN_REQUIRED", reason: "private" },
    });
    const h = harness({ youtube });
    const { json } = await force(h, ID);
    expect(json["result"]).toMatchObject({ status: "none", reason: "ineligible" });
    expect((await runsOf(ID))[0]).toMatchObject({ original_title: null, transcript: null });
  });

  it("keeps the video, and no transcript, when there are no captions", async () => {
    const h = harness({ youtube: fakeYouTube({ track: null }) });
    const { json } = await force(h, ID);
    expect(json["result"]).toMatchObject({ status: "none", reason: "no_transcript" });
    expect((await runsOf(ID))[0]).toMatchObject({
      original_title: "Original Title",
      transcript: null,
    });
    // An operator's row is not kept waiting for captions.
    expect((await store().listQueue(5)).total).toBe(0);
  });

  it("answers need and queues the video as an admin row on a bot check, recording no run", async () => {
    const youtube = botCheck();
    const h = harness({ youtube });
    const { json } = await force(h, ID);
    expect(json["started"]).toBe("server");
    expect(json["result"]).toMatchObject({ status: "need", retryAfter: expect.any(Number) });
    expect(await runsOf()).toEqual([]);
    expect((await store().stats(NOW)).breaker.open).toBe(true);
    expect((await store().listQueue(5)).queue).toMatchObject([
      { videoId: ID, origin: "admin", leasedUntil: 0 },
    ]);
  });

  it("queues the next force behind an open breaker without reading YouTube", async () => {
    const youtube = botCheck();
    const h = harness({ youtube });
    await force(h, ID);
    const reads = youtube.calls.length;
    const dearrow = h.dearrow.calls.length;

    const { res, json } = await force(h, ID2);
    expect(res.status).toBe(200);
    expect(json).toEqual({ videoId: ID2, started: "queued", why: "breaker" });
    expect(youtube.calls).toHaveLength(reads);
    expect(h.dearrow.calls).toHaveLength(dearrow);
    const queue = (await store().listQueue(5)).queue;
    expect(queue.map((q) => q.origin)).toEqual(["admin", "admin"]);
    expect(queue.map((q) => q.videoId).sort()).toEqual([ID, ID2].sort());
  });

  it("a fetcher then supplies it, and the run is recorded as admin and supplied", async () => {
    const blocked = harness({ youtube: botCheck() });
    await force(blocked, ID);
    const fetcher = await newToken("home", "fetcher");
    const leased = await call(harness().deps, get("/v1/wanted", fetcher.token));
    expect((await body(leased.res))["videos"]).toEqual([ID]);

    const h = harness();
    const supply = {
      video: {
        title: "Original Title",
        author: "A Channel",
        channelId: "UC123",
        lengthSeconds: 600,
        viewCount: 1000,
        keywords: [],
        shortDescription: "",
        isLive: false,
        isLiveContent: false,
        isUpcoming: false,
        isPrivate: false,
        isCrawlable: true,
      },
      track: { languageCode: "en", kind: "asr" },
      segments: [[0, "hello there"]],
    };
    const done = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID, supply }, fetcher.token),
    );
    await done.settled();
    expect(await body(done.res)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(await runsOf(ID)).toMatchObject([
      { origin: "admin", source: "supplied", outcome: "ok" },
    ]);
    const stats = (await adminGet(h, "/api/stats")).json;
    expect(stats["today"]["supplied"]).toEqual({ supplier: 0, fetcher: 1 });
    expect(stats["wanted"]["admin"]).toBe(0);
  });

  it("answers inflight, running nothing, while another call is generating the video", async () => {
    await store().begin({
      tokenHash: null,
      addressHash: null,
      videoId: ID,
      now: NOW,
      publicMode: true,
      limits: {
        genPerMin: 9,
        genPerDay: 9,
        publicGenPerAddressPerDay: 9,
        ytFetchPerMin: 9,
        dailyGenBudget: 9,
        dailyHaikuUsdCap: 3,
        supplyPerMin: 9,
        supplyPerDay: 9,
        wantedMax: 9,
      },
    });
    const h = harness();
    const { res, json } = await force(h, ID);
    expect(res.status).toBe(200);
    expect(json).toEqual({ videoId: ID, started: "inflight" });
    expect(h.youtube.calls).toEqual([]);
    expect(h.dearrow.calls).toEqual([]);
    expect(await runsOf()).toEqual([]);
  });

  it("closes an open breaker when told to, keeping the streak, and says so once", async () => {
    const youtube = botCheck();
    const h = harness({ youtube });
    await force(h, ID);
    expect((await store().stats(NOW)).breaker).toMatchObject({ open: true, consecutive: 1 });

    const first = await call(h.deps, asAdmin("POST", "/api/breaker/close"));
    expect(first.res.status).toBe(200);
    expect(await body(first.res)).toEqual({
      closed: true,
      breaker: { open: false, until: NOW, consecutive: 1 },
    });
    const again = await call(h.deps, asAdmin("POST", "/api/breaker/close"));
    expect(await body(again.res)).toEqual({
      closed: false,
      breaker: { open: false, until: NOW, consecutive: 1 },
    });

    // The next force reads YouTube again; blocked a second time, the wait is twice as long.
    const reads = youtube.calls.length;
    const { json } = await force(h, ID2);
    expect(json["started"]).toBe("server");
    expect(youtube.calls.length).toBeGreaterThan(reads);
    expect((await store().stats(NOW)).breaker).toEqual({
      open: true,
      until: NOW + 20 * 60,
      consecutive: 2,
    });
  });

  it("answers paused, with the start of the next UTC day, when the day's budget is used", async () => {
    const h = harness();
    await force(h, ID2, { DAILY_GEN_BUDGET: "1" });
    expect(h.llm.requests).toHaveLength(1);
    const { res, json } = await force(h, ID, { DAILY_GEN_BUDGET: "1" });
    expect(res.status).toBe(200);
    expect(json).toEqual({ videoId: ID, started: "paused", retryAfter: DAY_START + DAY });
    expect(h.llm.requests).toHaveLength(1);
    expect(await store().peek(ID, NOW)).toBeNull();
  });

  it("answers full, keeping the stored answer, when the queue holds only asked-for videos", async () => {
    const youtube = botCheck();
    const h = harness({ youtube });
    await force(h, ID2, { WANTED_MAX: "2" }); // opens the breaker and leaves one admin row
    await store().enqueueWanted([ID3], "ondemand", 0, NOW, 2);
    const { res, json } = await force(h, ID, { WANTED_MAX: "2" });
    expect(res.status).toBe(200);
    expect(json).toEqual({ videoId: ID, started: "full", retryAfter: NOW + 60 });
    expect((await store().listQueue(5)).queue.map((q) => q.videoId)).toEqual([ID2, ID3]);
  });

  it("queues with why pacing when the minute's reads are used up", async () => {
    const h = harness();
    await force(h, ID2, { YT_FETCH_PER_MIN: "1" });
    const { json } = await force(h, ID, { YT_FETCH_PER_MIN: "1" });
    expect(json).toEqual({ videoId: ID, started: "queued", why: "pacing" });
    expect((await store().listQueue(5)).queue).toMatchObject([{ videoId: ID, origin: "admin" }]);
  });

  it("answers pending when the run outlasts the wait, and finishes it in the background", async () => {
    const info = videoInfo();
    const youtube = fakeYouTube({
      player: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ kind: "ok", info, client: "web" }), 120),
        ),
    });
    const h = harness({
      youtube,
      timing: { generateWaitMs: 10, inflightWaitMs: 300, inflightPollMs: 10 },
    });
    const { res, settled } = await call(h.deps, asAdmin("POST", "/api/force", { video: ID }));
    const json = await body(res);
    expect(res.status).toBe(200);
    expect(json).toEqual({
      videoId: ID,
      started: "server",
      result: { status: "pending", retryAfter: NOW + PENDING_RETRY_SEC },
    });
    expect((await adminGet(h, `/api/videos/${ID}`)).json["current"]).toMatchObject({
      status: "pending",
    });

    // A second force while it runs changes nothing.
    expect((await force(h, ID)).json).toEqual({ videoId: ID, started: "inflight" });

    await settled();
    expect(await store().peek(ID, NOW)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(await runsOf(ID)).toMatchObject([{ origin: "admin", outcome: "ok" }]);
  });

  it.each([
    [`https://www.youtube.com/watch?v=${ID}&t=5s`],
    [`https://youtu.be/${ID}?si=abc`],
    [`https://www.youtube.com/shorts/${ID}`],
    [`m.youtube.com/watch?v=${ID}`],
    [`  ${ID} `],
  ])("takes %s as the video", async (video) => {
    const h = harness();
    const { json } = await force(h, video);
    expect(json).toMatchObject({ videoId: ID, started: "server", result: { status: "ok" } });
    expect(await store().peek(ID, NOW)).toMatchObject({ status: "ok" });
  });

  it("uses the same providers and model settings as any other generation", async () => {
    const h = harness();
    await force(h, ID);
    expect(h.llm.requests[0]?.providers).toEqual([PROVIDER]);
  });
});

// ------------------------------------------------------------------ privacy

describe("privacy of runs and logs", () => {
  it("keeps no token id, token, hash, label, role or address in runs written through real HTTP calls", async () => {
    const supplier = await newToken("very-private-phone-label", "supplier");
    const fetcher = await newToken("very-private-nas-label", "fetcher");
    const ip = "203.0.113.77";
    const h = harness();

    // A token's own generate request, a public-mode request from an address, a supplied read, a forced one.
    await (
      await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, supplier.token))
    ).settled();
    await (
      await call(
        h.deps,
        send("POST", "/v1/titles", { videoId: ID2 }, undefined, { "cf-connecting-ip": ip }),
        { PUBLIC_MODE: "true" },
      )
    ).settled();
    await store().enqueueWanted([ID3], "feed", 0, NOW);
    await (
      await call(
        h.deps,
        send(
          "POST",
          "/v1/titles",
          {
            videoId: ID3,
            supply: {
              video: {
                title: "Original Title",
                author: "A Channel",
                channelId: "UC123",
                lengthSeconds: 600,
                viewCount: 1000,
                keywords: [],
                shortDescription: "",
                isLive: false,
                isLiveContent: false,
                isUpcoming: false,
                isPrivate: false,
                isCrawlable: true,
              },
              track: { languageCode: "en", kind: "asr" },
              segments: [[0, "hello there"]],
            },
          },
          fetcher.token,
        ),
      )
    ).settled();
    await force(h, ID);

    const runs = await runsOf();
    expect(runs).toHaveLength(4);
    expect(runs.map((r) => [r["video_id"], r["origin"], r["source"]])).toEqual([
      [ID, "ondemand", "server"],
      [ID2, "ondemand", "server"],
      [ID3, "feed", "supplied"],
      [ID, "admin", "server"],
    ]);
    const text = JSON.stringify(runs);
    for (const secret of [
      supplier.id,
      supplier.token,
      supplier.hash,
      fetcher.id,
      fetcher.token,
      fetcher.hash,
      "very-private",
      ip,
      "supplier",
      "fetcher",
      "reader",
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    // The tokens and the address are not anywhere in the store as plain values.
    const dump = await dumpStore();
    expect(dump).not.toContain(supplier.token);
    expect(dump).not.toContain(fetcher.token);
    expect(dump).not.toContain(ip);
  });

  it("writes no log line that names a video, whatever the force does", async () => {
    const lines: string[] = [];
    for (const method of ["log", "error", "warn", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      });
    }
    const ids = [
      "fl000000001",
      "fl000000002",
      "fl000000003",
      "fl000000004",
      "fl000000005",
      "fl000000006",
      "fl000000007",
      "fl000000008",
    ];
    const [okId, communityId, unlistedId, botId, queuedId, errorId, inflightId, pausedId] = ids as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];

    await force(harness(), okId);
    await force(
      harness({
        fetchFn: () =>
          Promise.resolve(
            new Response(JSON.stringify({ [communityId]: { titles: [{ title: "t", votes: 1 }] } })),
          ),
      }),
      communityId,
    );
    await force(harness({ youtube: realRules(videoInfo({ isCrawlable: false })) }), unlistedId);
    const blocked = harness({ youtube: botCheck() });
    await force(blocked, botId);
    await force(blocked, queuedId);
    const failing = fakeYouTube();
    failing.fetchPlayer = () => Promise.reject(new Error(`boom for ${errorId}`));
    await force(harness({ youtube: failing }), `https://youtu.be/${errorId}`).catch(
      () => undefined,
    );
    await store().begin({
      tokenHash: null,
      addressHash: null,
      videoId: inflightId,
      now: NOW,
      publicMode: true,
      limits: {
        genPerMin: 9,
        genPerDay: 9,
        publicGenPerAddressPerDay: 9,
        ytFetchPerMin: 9,
        dailyGenBudget: 9,
        dailyHaikuUsdCap: 3,
        supplyPerMin: 9,
        supplyPerDay: 9,
        wantedMax: 9,
      },
    });
    await force(harness(), inflightId);
    await force(harness(), pausedId, { DAILY_GEN_BUDGET: "1" });

    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join("\n");
    for (const id of ids) expect(all, id).not.toContain(id);
    for (const secret of ["Original Title", "A Channel", "UC123", "hello there", "A Fine Title"]) {
      expect(all, secret).not.toContain(secret);
    }
  });
});

// ------------------------------------------------------------------ the tick

describe("the tick records its runs", () => {
  it("reads operator-asked rows first, and records each run with the origin of its queue row", async () => {
    expect(TICK_BATCH).toBe(2);
    await store().enqueueWanted([ID3], "feed", 0, NOW);
    await store().enqueueWanted([ID2], "ondemand", 0, NOW + 1);
    await store().enqueueWanted([ID], "admin", 0, NOW + 2);
    const h = harness();
    await runTick(env, h.deps, NOW + 10);

    expect(
      (await runsOf()).map((r) => [r["video_id"], r["origin"], r["source"], r["outcome"]]),
    ).toEqual([
      [ID, "admin", "server", "ok"],
      [ID2, "ondemand", "server", "ok"],
    ]);
    expect((await store().listQueue(5)).queue.map((q) => [q.videoId, q.origin])).toEqual([
      [ID3, "feed"],
    ]);
  });

  it("does not keep an operator-asked row waiting for captions", async () => {
    await store().enqueueWanted([ID], "admin", 0, NOW);
    const h = harness({ youtube: fakeYouTube({ track: null }) });
    await runTick(env, h.deps, NOW + 10);
    expect((await runsOf(ID))[0]).toMatchObject({ origin: "admin", reason: "no_transcript" });
    expect((await store().listQueue(5)).total).toBe(0);
  });
});
