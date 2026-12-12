import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  buildSupply,
  botBackoffSeconds,
  leaseWanted,
  processVideo,
  readConfig,
  run,
  supply,
  thin,
  type Config,
  type Deps,
  type Family,
} from "../../../fetcher/lib.ts";
import type { FetchFn, PlayerResult } from "../../../src/types.ts";

function fixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/${name}`, import.meta.url).pathname, "utf8");
}

const BOT = JSON.stringify({
  playabilityStatus: {
    status: "LOGIN_REQUIRED",
    reason: `Sign in to confirm you${String.fromCharCode(0x2019)}re not a bot`,
  },
});

const cfg: Config = {
  url: "https://retitle.example.com",
  token: "tok",
  intervalSeconds: 60,
  batch: 5,
  idleSeconds: 60,
  debug: false,
  bothFamilies: false,
};

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text, { status, headers });
}

interface Env {
  deps: Deps;
  sleeps: number[];
  logs: Record<string, unknown>[];
  calls: { url: string; init?: RequestInit }[];
  posted: () => Record<string, unknown>[];
}

/** Routes by URL: server wanted, server titles, YouTube player, YouTube captions. */
function makeEnv(
  routes: { wanted?: Handler; titles?: Handler; player?: Handler; captions?: Handler },
  nowMs = 1_000_000,
): Env {
  const calls: Env["calls"] = [];
  const sleeps: number[] = [];
  const logs: Record<string, unknown>[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    let h: Handler | undefined;
    if (url.startsWith("https://retitle.example.com/v1/wanted")) h = routes.wanted;
    else if (url.startsWith("https://retitle.example.com/v1/titles")) h = routes.titles;
    else if (url.includes("/youtubei/")) h = routes.player;
    else if (url.includes("timedtext")) h = routes.captions;
    if (!h) throw new Error(`unexpected request to ${url}`);
    return h(url, init);
  };
  return {
    deps: {
      fetchFn,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => nowMs,
      log: (l) => logs.push(l),
    },
    sleeps,
    logs,
    calls,
    posted: () =>
      calls
        .filter((c) => c.url.includes("/v1/titles"))
        .map((c) => JSON.parse(String(c.init?.body)) as Record<string, unknown>),
  };
}

const okTitles: Handler = () => json({ status: "ok", title: "x" });

describe("readConfig", () => {
  const base = { RETITLE_URL: "https://retitle.example.com/", RETITLE_TOKEN: "t" };
  it("applies defaults and strips the trailing slash", () => {
    expect(readConfig(base)).toEqual({
      url: "https://retitle.example.com",
      token: "t",
      intervalSeconds: 60,
      batch: 5,
      idleSeconds: 60,
      debug: false,
      bothFamilies: false,
    });
  });
  it("reads IP_FAMILIES, and fits the batch to the shorter pause it brings", () => {
    const at = (IP_FAMILIES?: string) =>
      readConfig({ ...base, INTERVAL_SECONDS: "120", BATCH: "20", IP_FAMILIES });
    expect(at()).toMatchObject({ bothFamilies: false, batch: 4 });
    expect(at("system")).toMatchObject({ bothFamilies: false, batch: 4 });
    expect(at("both")).toMatchObject({ bothFamilies: true, batch: 9 });
    expect(at(" Both ")).toMatchObject({ bothFamilies: true });
    expect(() => at("6")).toThrow(/IP_FAMILIES/);
    expect(() => at("ipv6")).toThrow(/IP_FAMILIES/);
  });
  it("reads every setting", () => {
    const c = readConfig({
      ...base,
      INTERVAL_SECONDS: "20",
      BATCH: "20",
      IDLE_SECONDS: "5",
      DEBUG: "1",
    });
    expect(c).toMatchObject({ intervalSeconds: 20, batch: 20, idleSeconds: 5, debug: true });
  });
  it("clamps the batch so it fits in the 10 minute reservation", () => {
    const at = (INTERVAL_SECONDS: string, BATCH?: string) =>
      readConfig({ ...base, INTERVAL_SECONDS, BATCH }).batch;
    expect(at("60", "20")).toBe(9);
    expect(at("180", "5")).toBe(3);
    expect(at("20", "20")).toBe(20);
    expect(at("600", "5")).toBe(1);
    expect(at("60")).toBe(5);
  });
  it("rejects missing and invalid values", () => {
    expect(() => readConfig({ RETITLE_TOKEN: "t" })).toThrow(/RETITLE_URL/);
    expect(() => readConfig({ RETITLE_URL: "https://x.example" })).toThrow(/RETITLE_TOKEN/);
    expect(() => readConfig({ ...base, RETITLE_URL: "http://x.example" })).toThrow(/https/);
    expect(() => readConfig({ ...base, RETITLE_URL: "nonsense" })).toThrow(/valid URL/);
    expect(() => readConfig({ ...base, RETITLE_URL: "https://x.example/api" })).toThrow(/origin/);
    expect(() => readConfig({ ...base, INTERVAL_SECONDS: "19" })).toThrow(/INTERVAL_SECONDS/);
    expect(() => readConfig({ ...base, INTERVAL_SECONDS: "abc" })).toThrow(/INTERVAL_SECONDS/);
    expect(() => readConfig({ ...base, BATCH: "0" })).toThrow(/BATCH/);
    expect(() => readConfig({ ...base, BATCH: "21" })).toThrow(/BATCH/);
    expect(() => readConfig({ ...base, IDLE_SECONDS: "1.5" })).toThrow(/IDLE_SECONDS/);
  });
});

describe("thin", () => {
  it("leaves short lists alone and keeps every k-th item of long ones", () => {
    expect(thin([1, 2, 3], 5)).toEqual([1, 2, 3]);
    const long = Array.from({ length: 45_000 }, (_, i) => i);
    const out = thin(long, 12_000);
    expect(out.length).toBeLessThanOrEqual(12_000);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(4);
    expect(out.at(-1)).toBeGreaterThan(44_990);
  });
});

describe("buildSupply", () => {
  const info = {
    videoId: "MMzDZi_nZFo",
    title: "T".repeat(400),
    author: "A".repeat(400),
    channelId: "UC1",
    lengthSeconds: 100,
    viewCount: null,
    keywords: Array.from({ length: 40 }, (_, i) => `k${i}${"x".repeat(80)}`),
    shortDescription: "d".repeat(900),
    isLive: false,
    isLiveContent: true,
    isUpcoming: false,
    isPrivate: false,
    isCrawlable: true as boolean | null,
    musicVideoType: null,
    isShort: false as boolean | null,
    captionTracks: [],
  };
  const ok = (over: Partial<typeof info> = {}): PlayerResult => ({
    kind: "ok",
    client: "IOS",
    info: { ...info, ...over },
  });
  const track = { baseUrl: "https://x", languageCode: "en", kind: "asr" as const };

  it("builds the normal form with truncated fields", () => {
    const b = buildSupply("MMzDZi_nZFo", ok() as never, track, [
      { tMs: 0, text: "a" },
      { tMs: 1500, text: "b" },
    ]);
    const s = b.supply as { video: Record<string, unknown>; track: unknown; segments: unknown };
    expect(b.videoId).toBe("MMzDZi_nZFo");
    expect(s.video.title).toHaveLength(300);
    expect(s.video.author).toHaveLength(300);
    expect(s.video.shortDescription).toHaveLength(500);
    expect(s.video.keywords).toHaveLength(30);
    expect((s.video.keywords as string[])[0]).toHaveLength(60);
    expect(s.video.viewCount).toBeNull();
    expect(s.video.isCrawlable).toBe(true);
    expect(s.video.isLiveContent).toBe(true);
    expect(s.video).not.toHaveProperty("captionTracks");
    expect(s.track).toEqual({ languageCode: "en", kind: "asr" });
    expect(s.segments).toEqual([
      [0, "a"],
      [1500, "b"],
    ]);
  });
  it("sends isShort when the player answer settled it, and leaves it out otherwise", () => {
    const v = (over: Partial<typeof info>) =>
      buildSupply("MMzDZi_nZFo", ok(over) as never, null, []).supply.video as Record<
        string,
        unknown
      >;
    expect(v({ isShort: true }).isShort).toBe(true);
    expect(v({ isShort: false }).isShort).toBe(false);
    expect(v({ isShort: null })).not.toHaveProperty("isShort");
  });
  it("copies musicVideoType, string or null", () => {
    const v = (over: Partial<typeof info>) =>
      buildSupply("MMzDZi_nZFo", ok(over) as never, null, []).supply.video as Record<
        string,
        unknown
      >;
    expect(v({ musicVideoType: "MUSIC_VIDEO_TYPE_OMV" as never }).musicVideoType).toBe(
      "MUSIC_VIDEO_TYPE_OMV",
    );
    expect(v({}).musicVideoType).toBeNull();
  });
  it("cuts by UTF-16 length without splitting a surrogate pair", () => {
    const emoji = String.fromCodePoint(0x1f600);
    const text = "a".repeat(499) + emoji + "tail";
    const b = buildSupply("MMzDZi_nZFo", ok({ title: text }) as never, track, [
      { tMs: 0, text },
      { tMs: 1, text: "b".repeat(500) },
    ]);
    const seg = (b.supply.segments as [number, string][])[0]?.[1] ?? "";
    expect(seg).toBe("a".repeat(499));
    expect((b.supply.segments as [number, string][])[1]?.[1]).toHaveLength(500);
    expect((b.supply.video as { title: string }).title).toBe("a".repeat(300));
    const long = emoji.repeat(200); // 400 units
    const t = (
      buildSupply("MMzDZi_nZFo", ok({ title: long }) as never, null, []).supply.video as {
        title: string;
      }
    ).title;
    expect(t).toHaveLength(300);
    expect(t).toBe(emoji.repeat(150));
  });
  it("omits isCrawlable when the response had none", () => {
    const b = buildSupply("MMzDZi_nZFo", ok({ isCrawlable: null }) as never, track, []);
    expect(b.supply.video).not.toHaveProperty("isCrawlable");
  });
  it("sends the no-caption form", () => {
    const b = buildSupply("MMzDZi_nZFo", ok() as never, null, []);
    expect(b.supply).toMatchObject({ track: null, segments: [] });
  });
  it("sends only unavailable for a refused video", () => {
    const b = buildSupply(
      "MMzDZi_nZFo",
      { kind: "unavailable", status: "ERROR", reason: "x" },
      null,
      [],
    );
    expect(b).toEqual({ videoId: "MMzDZi_nZFo", supply: { unavailable: true } });
  });
  it("thins to at most 12000 segments", () => {
    const segs = Array.from({ length: 50_001 }, (_, i) => ({ tMs: i, text: `s${i}` }));
    const b = buildSupply("MMzDZi_nZFo", ok() as never, track, segs);
    const out = b.supply.segments as [number, string][];
    expect(out.length).toBeLessThanOrEqual(12_000);
    expect(out[0]).toEqual([0, "s0"]);
    expect(out[1]?.[0]).toBe(5);
  });
});

describe("leaseWanted", () => {
  it("returns the videos and sends the token and limit", async () => {
    const env = makeEnv({ wanted: () => json({ videos: ["a", "b"], retryAfter: 1_700_000_000 }) });
    const r = await leaseWanted(cfg, env.deps);
    expect(r).toEqual({ kind: "ok", videos: ["a", "b"], retryAfter: 1_700_000_000 });
    expect(env.calls[0]?.url).toBe("https://retitle.example.com/v1/wanted?limit=5");
    expect((env.calls[0]?.init?.headers as Record<string, string>).authorization).toBe(
      "Bearer tok",
    );
  });
  it.each([401, 403])("maps %i to unauthorized", async (status) => {
    const env = makeEnv({ wanted: () => json({ error: "x" }, status) });
    expect(await leaseWanted(cfg, env.deps)).toEqual({ kind: "unauthorized" });
  });
  it("honours Retry-After on 429 and 503, defaulting to 5 minutes", async () => {
    let n = 0;
    const env = makeEnv({
      wanted: () => (++n === 1 ? json({}, 429, { "retry-after": "42" }) : json({}, 503)),
    });
    expect(await leaseWanted(cfg, env.deps)).toEqual({ kind: "retry", seconds: 42 });
    expect(await leaseWanted(cfg, env.deps)).toEqual({ kind: "retry", seconds: 300 });
  });
  it("reports other failures as errors", async () => {
    expect((await leaseWanted(cfg, makeEnv({ wanted: () => json({}, 500) }).deps)).kind).toBe(
      "error",
    );
    expect((await leaseWanted(cfg, makeEnv({ wanted: () => json("nope") }).deps)).kind).toBe(
      "error",
    );
    expect((await leaseWanted(cfg, makeEnv({ wanted: () => json({ x: 1 }) }).deps)).kind).toBe(
      "error",
    );
    const boom = makeEnv({
      wanted: () => {
        throw new Error("offline");
      },
    });
    expect(await leaseWanted(cfg, boom.deps)).toEqual({ kind: "error", message: "offline" });
  });
});

describe("supply", () => {
  const body = { videoId: "MMzDZi_nZFo", supply: { unavailable: true } };
  it.each(["ok", "none", "need", "pending"])("parses status %s", async (status) => {
    const env = makeEnv({ titles: () => json({ status }, status === "pending" ? 202 : 200) });
    expect(await supply(cfg, env.deps, body)).toEqual({ kind: "ok", status });
    expect(env.calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(env.calls[0]?.init?.body))).toEqual(body);
  });
  it("maps failures", async () => {
    const one = (status: number, h: Record<string, string> = {}) =>
      supply(cfg, makeEnv({ titles: () => json({}, status, h) }).deps, body);
    expect(await one(401)).toEqual({ kind: "unauthorized" });
    expect(await one(403)).toEqual({ kind: "unauthorized" });
    expect(await one(413)).toEqual({ kind: "too_large" });
    expect(await one(400)).toEqual({ kind: "rejected" });
    expect(await one(429, { "retry-after": "7" })).toEqual({ kind: "retry", seconds: 7 });
    expect(await one(503)).toEqual({ kind: "retry", seconds: 300 });
    expect((await one(500)).kind).toBe("error");
  });
  it("rejects an answer with an unknown status", async () => {
    const env = makeEnv({ titles: () => json({ status: "weird" }) });
    expect((await supply(cfg, env.deps, body)).kind).toBe("error");
  });
});

describe("processVideo", () => {
  const id = "MMzDZi_nZFo";
  it("supplies the video and its transcript", async () => {
    const env = makeEnv({
      player: () => json(fixture("player-asr-and-manual.json")),
      captions: () => json(fixture("json3-asr-and-manual.json")),
      titles: okTitles,
    });
    const r = await processVideo(cfg, env.deps, id);
    expect(r).toEqual({ outcome: "supplied", playerOk: true });
    const [posted] = env.posted();
    const s = posted?.supply as { track: unknown; segments: unknown[]; video: { title: string } };
    expect(posted?.videoId).toBe(id);
    expect(s.track).toEqual({ languageCode: "en", kind: "manual" });
    expect(s.segments.length).toBeGreaterThan(3);
    expect(s.video.title).not.toBe("");
  });
  it("supplies the no-caption form when there is no track", async () => {
    const env = makeEnv({
      player: () => json(fixture("player-no-captions.json")),
      titles: okTitles,
    });
    const r = await processVideo(cfg, env.deps, "4pNhtYrmY68");
    expect(r).toEqual({ outcome: "no_captions", playerOk: true });
    expect(env.posted()[0]?.supply).toMatchObject({ track: null, segments: [] });
    expect(env.calls.some((c) => c.url.includes("timedtext"))).toBe(false);
  });
  it("reports a Short without reading its captions", async () => {
    const short = JSON.parse(fixture("player-asr-only-short.json")) as Record<string, unknown>;
    short["streamingData"] = { adaptiveFormats: [{ width: 1080, height: 1920 }] };
    const env = makeEnv({ player: () => json(short), titles: okTitles });
    const r = await processVideo(cfg, env.deps, id);
    expect(r).toEqual({ outcome: "short", playerOk: true });
    expect(env.posted()[0]?.supply).toMatchObject({
      video: { isShort: true },
      track: null,
      segments: [],
    });
    expect(env.calls.some((c) => c.url.includes("timedtext"))).toBe(false);
  });
  it("supplies unavailable for a refused video", async () => {
    const env = makeEnv({
      player: () => json(fixture("player-nonexistent.json")),
      titles: okTitles,
    });
    const r = await processVideo(cfg, env.deps, "AAAAAAAAAAA");
    expect(r).toEqual({ outcome: "unavailable", playerOk: true });
    expect(env.posted()[0]).toEqual({ videoId: "AAAAAAAAAAA", supply: { unavailable: true } });
  });
  it("returns bot_check without supplying", async () => {
    const env = makeEnv({ player: () => json(BOT), titles: okTitles });
    expect(await processVideo(cfg, env.deps, id)).toEqual({
      outcome: "bot_check",
      playerOk: false,
    });
    expect(env.posted()).toHaveLength(0);
  });
  it("handles an HTTP 429 from the player like a bot check", async () => {
    const env = makeEnv({ player: () => json({}, 429), titles: okTitles });
    expect(await processVideo(cfg, env.deps, id)).toEqual({
      outcome: "bot_check",
      playerOk: false,
    });
    expect(env.posted()).toHaveLength(0);
  });
  it("logs a rejected supply as its own event, with the id only when debugging", async () => {
    const mk = () =>
      makeEnv({
        player: () => json(fixture("player-no-captions.json")),
        titles: () => json({ error: "bad_supply" }, 400),
      });
    const env = mk();
    await processVideo(cfg, env.deps, id);
    expect(env.logs).toEqual([{ evt: "supply_rejected", reason: "rejected" }]);
    const dbg = mk();
    await processVideo({ ...cfg, debug: true }, dbg.deps, id);
    expect(dbg.logs[0]).toMatchObject({ evt: "supply_rejected", videoId: id });
  });
  it("returns error without supplying when the player fails", async () => {
    const env = makeEnv({ player: () => json({}, 500), titles: okTitles });
    expect((await processVideo(cfg, env.deps, id)).outcome).toBe("error");
    expect(env.posted()).toHaveLength(0);
  });
  it("returns error without supplying when the transcript fails", async () => {
    const env = makeEnv({
      player: () => json(fixture("player-asr-and-manual.json")),
      captions: () => json("", 500),
      titles: okTitles,
    });
    expect(await processVideo(cfg, env.deps, id)).toEqual({ outcome: "error", playerOk: true });
    expect(env.posted()).toHaveLength(0);
  });
  it("backs off when the caption host answers 429", async () => {
    const env = makeEnv({
      player: () => json(fixture("player-asr-and-manual.json")),
      captions: () => json("", 429),
      titles: okTitles,
    });
    expect((await processVideo(cfg, env.deps, id)).outcome).toBe("bot_check");
    expect(env.posted()).toHaveLength(0);
  });
  it("reports server refusals", async () => {
    const mk = (status: number) =>
      makeEnv({
        player: () => json(fixture("player-no-captions.json")),
        titles: () => json({}, status, { "retry-after": "9" }),
      });
    expect((await processVideo(cfg, mk(401).deps, id)).outcome).toBe("unauthorized");
    expect((await processVideo(cfg, mk(400).deps, id)).outcome).toBe("rejected");
    expect(await processVideo(cfg, mk(429).deps, id)).toEqual({
      outcome: "retry",
      playerOk: true,
      retrySeconds: 9,
    });
  });
  it("drops the video on a 413 and does not retry", async () => {
    const env = makeEnv({
      player: () => json(fixture("player-asr-and-manual.json")),
      captions: () => json(fixture("json3-asr-and-manual.json")),
      titles: () => json({ error: "too_large" }, 413),
    });
    expect(await processVideo(cfg, env.deps, id)).toEqual({ outcome: "rejected", playerOk: true });
    expect(env.posted()).toHaveLength(1);
  });
  it("skips a refusal that says nothing about the video", async () => {
    const refusal = (status: string, reason: string) =>
      makeEnv({
        player: () => json({ playabilityStatus: { status, reason } }),
        titles: okTitles,
      });
    for (const [status, reason] of [
      ["LOGIN_REQUIRED", "Sign in to confirm your age"],
      ["UNPLAYABLE", "The uploader has not made this video available in your country"],
      ["LOGIN_REQUIRED", "This video may be inappropriate for some users."],
    ] as const) {
      const env = refusal(status, reason);
      expect(await processVideo(cfg, env.deps, id)).toEqual({ outcome: "skipped", playerOk: true });
      expect(env.posted()).toHaveLength(0);
    }
  });
  it("supplies unavailable when the reason says the video is private", async () => {
    const env = makeEnv({
      player: () =>
        json({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "This video is private" } }),
      titles: okTitles,
    });
    expect((await processVideo(cfg, env.deps, id)).outcome).toBe("unavailable");
    expect(env.posted()[0]?.supply).toEqual({ unavailable: true });
  });
  it("skips a video whose response has no isCrawlable", async () => {
    const body = JSON.parse(fixture("player-no-captions.json")) as {
      videoDetails: Record<string, unknown>;
    };
    delete body.videoDetails.isCrawlable;
    const env = makeEnv({ player: () => json(body), titles: okTitles });
    expect(await processVideo(cfg, env.deps, "4pNhtYrmY68")).toEqual({
      outcome: "skipped",
      playerOk: true,
    });
    expect(env.posted()).toHaveLength(0);
  });
  it("does not log the video id unless debugging", async () => {
    const env = makeEnv({ player: () => json({}, 500) });
    await processVideo(cfg, env.deps, id);
    expect(JSON.stringify(env.logs)).not.toContain(id);
    const dbg = makeEnv({ player: () => json({}, 500) });
    await processVideo({ ...cfg, debug: true }, dbg.deps, id);
    expect(JSON.stringify(dbg.logs)).toContain(id);
  });
});

describe("botBackoffSeconds", () => {
  it("starts at 30 minutes, doubles, and stops at 6 hours", () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(botBackoffSeconds)).toEqual([
      1800, 3600, 7200, 14400, 21600, 21600, 21600,
    ]);
  });
});

describe("run", () => {
  const ids = ["MMzDZi_nZFo", "4pNhtYrmY68"];
  const wantedWith =
    (videos: string[], retryAfter = 0): Handler =>
    () =>
      json({ videos, retryAfter });

  it("sleeps one interval after each video", async () => {
    const env = makeEnv({
      wanted: wantedWith(ids),
      player: () => json(fixture("player-no-captions.json")),
      titles: okTitles,
    });
    await run(cfg, env.deps, { maxLoops: 1 });
    expect(env.sleeps).toEqual([60_000, 60_000]);
    expect(env.logs.filter((l) => l.evt === "video")).toHaveLength(2);
    expect(JSON.stringify(env.logs)).not.toContain(ids[0]);
    expect(env.logs.at(-1)).toEqual({ evt: "stop" });
  });

  it("sleeps until retryAfter on an empty queue, but at least IDLE_SECONDS", async () => {
    const now = 1_000_000; // ms -> 1000 s
    const far = makeEnv({ wanted: wantedWith([], 1000 + 300) }, now);
    await run(cfg, far.deps, { maxLoops: 1 });
    expect(far.sleeps).toEqual([300_000]);
    const near = makeEnv({ wanted: wantedWith([], 1000 + 5) }, now);
    await run(cfg, near.deps, { maxLoops: 1 });
    expect(near.sleeps).toEqual([60_000]);
    const past = makeEnv({ wanted: wantedWith([], 0) }, now);
    await run(cfg, past.deps, { maxLoops: 1 });
    expect(past.sleeps).toEqual([60_000]);
  });

  it("backs off on bot checks: doubles, drops the batch, resets after a good read", async () => {
    // fetchPlayer tries several clients per video; count videos by the first client's requests.
    const script = [true, true, false, true];
    let video = -1;
    let firstClient: string | null = null;
    let botThisVideo = false;
    const env = makeEnv({
      wanted: wantedWith(ids),
      player: (_url, init) => {
        const client = (
          JSON.parse(String(init?.body)) as { context: { client: { clientName: string } } }
        ).context.client.clientName;
        firstClient ??= client;
        if (client === firstClient) botThisVideo = script[++video] ?? false;
        return botThisVideo ? json(BOT) : json(fixture("player-no-captions.json"));
      },
      titles: okTitles,
    });
    await run(cfg, env.deps, { maxLoops: 3 });
    // Two bot checks double the wait. Then one good video resets it, so the next bot check in
    // the same batch starts again from 30 minutes (without the reset it would be 2 hours).
    expect(env.sleeps).toEqual([1_800_000, 3_600_000, 60_000, 1_800_000]);
    expect(env.posted()).toHaveLength(1);
  });

  it("caps the bot-check sleep at 6 hours", async () => {
    const env = makeEnv({ wanted: wantedWith(ids), player: () => json(BOT) });
    await run(cfg, env.deps, { maxLoops: 8 });
    expect(env.sleeps.at(-1)).toBe(21_600_000);
    expect(env.sleeps).toEqual([
      1_800_000, 3_600_000, 7_200_000, 14_400_000, 21_600_000, 21_600_000, 21_600_000, 21_600_000,
    ]);
  });

  it("drops the rest of a batch once 9 minutes have passed since the lease", async () => {
    const many = Array.from({ length: 10 }, () => "4pNhtYrmY68");
    const env = makeEnv({
      wanted: wantedWith(many),
      player: () => json(fixture("player-no-captions.json")),
      titles: okTitles,
    });
    let t = 1_000_000;
    env.deps.now = () => t;
    env.deps.sleep = async (ms) => {
      env.sleeps.push(ms);
      t += ms;
    };
    await run({ ...cfg, batch: 10 }, env.deps, { maxLoops: 1 });
    expect(env.posted()).toHaveLength(9);
    expect(env.logs).toContainEqual({ evt: "lease_expired", dropped: 1 });
  });

  it("sleeps 10 minutes on an auth failure and keeps going", async () => {
    let n = 0;
    const env = makeEnv({
      wanted: () => (++n < 3 ? json({}, 401) : json({ videos: [], retryAfter: 0 })),
    });
    await run(cfg, env.deps, { maxLoops: 3 });
    expect(env.sleeps).toEqual([600_000, 600_000, 60_000]);
  });

  it("sleeps 10 minutes when supplying is refused", async () => {
    const env = makeEnv({
      wanted: wantedWith(ids),
      player: () => json(fixture("player-no-captions.json")),
      titles: () => json({}, 403),
    });
    await run(cfg, env.deps, { maxLoops: 1 });
    expect(env.sleeps).toEqual([600_000]);
  });

  it("honours Retry-After from the server", async () => {
    const env = makeEnv({ wanted: () => json({}, 429, { "retry-after": "90" }) });
    await run(cfg, env.deps, { maxLoops: 1 });
    expect(env.sleeps).toEqual([90_000]);
  });

  it("sleeps IDLE_SECONDS after other lease failures", async () => {
    const env = makeEnv({ wanted: () => json({}, 500) });
    await run(cfg, env.deps, { maxLoops: 1 });
    expect(env.sleeps).toEqual([60_000]);
  });

  it("still paces after a failed video and never throws", async () => {
    const env = makeEnv({
      wanted: wantedWith(ids),
      player: () => {
        throw new Error("network down");
      },
    });
    // fetchPlayer swallows the error; a broken log function must not escape either.
    let bad = 0;
    env.deps.log = () => {
      if (bad++ === 1) throw new Error("log failed");
    };
    await expect(run(cfg, env.deps, { maxLoops: 2 })).resolves.toBeUndefined();
    expect(env.sleeps.length).toBeGreaterThan(0);
  });

  it("stops between videos when asked", async () => {
    let stop = false;
    const env = makeEnv({
      wanted: wantedWith(ids),
      player: () => json(fixture("player-no-captions.json")),
      titles: okTitles,
    });
    env.deps.shouldStop = () => stop;
    env.deps.sleep = async (ms) => {
      env.sleeps.push(ms);
      stop = true;
    };
    await run(cfg, env.deps);
    expect(env.posted()).toHaveLength(1);
    expect(env.sleeps).toEqual([60_000]);
  });
});

describe("run with IP_FAMILIES=both", () => {
  const both: Config = { ...cfg, bothFamilies: true };
  const ids = ["MMzDZi_nZFo", "4pNhtYrmY68", "dQw4w9WgXcQ", "9bZkp7q19f0", "kJQP7kiw5Fk"];
  const lease: Handler = () => json({ videos: ids, retryAfter: 0 });
  const good = () => json(fixture("player-no-captions.json"));

  interface FamilyRoutes {
    /** Answer of the server's health page through this family; throw for "no way out". */
    healthz?: (family: Family) => Response;
    player?: (family: Family) => Response;
  }

  /** makeEnv plus one recording fetch per family and a clock that sleeping moves forward. */
  function familyEnv(routes: Parameters<typeof makeEnv>[0], fam: FamilyRoutes = {}) {
    const env = makeEnv(routes);
    let clock = 1_000_000;
    const via: { family: Family; kind: "healthz" | "youtube" }[] = [];
    const familyFetch =
      (family: Family): FetchFn =>
      async (url) => {
        if (url === "https://retitle.example.com/healthz") {
          via.push({ family, kind: "healthz" });
          return fam.healthz?.(family) ?? json({ ok: true });
        }
        if (!url.includes("/youtubei/")) throw new Error(`unexpected family request to ${url}`);
        via.push({ family, kind: "youtube" });
        return fam.player?.(family) ?? good();
      };
    const deps: Deps = {
      ...env.deps,
      now: () => clock,
      sleep: async (ms) => {
        env.sleeps.push(ms);
        clock += ms;
      },
      familyFetch: { 4: familyFetch(4), 6: familyFetch(6) },
    };
    const videos = () => env.logs.filter((l) => l.evt === "video").map((l) => l.family);
    const events = (evt: string) => env.logs.filter((l) => l.evt === evt);
    /** The family of each YouTube request, with repeats inside one video folded together. */
    const youtube = () =>
      via
        .filter((v) => v.kind === "youtube")
        .map((v) => v.family)
        .filter((f, i, all) => i === 0 || all[i - 1] !== f);
    return { env, deps, via, videos, events, youtube };
  }

  it("alternates the two families and pauses half an interval after each video", async () => {
    const t = familyEnv({ wanted: lease, titles: okTitles });
    await run(both, t.deps, { maxLoops: 1 });
    expect(t.env.logs[0]).toMatchObject({ evt: "start", families: "both" });
    expect(t.events("families")).toEqual([{ evt: "families", active: [4, 6] }]);
    expect(t.videos()).toEqual([4, 6, 4, 6, 4]);
    expect(t.youtube()).toEqual([4, 6, 4, 6, 4]);
    expect(t.env.sleeps).toEqual([30_000, 30_000, 30_000, 30_000, 30_000]);
    // The queue and the answers stay on the ordinary fetch: only YouTube is split.
    expect(t.env.calls.every((c) => c.url.startsWith("https://retitle.example.com/v1/"))).toBe(
      true,
    );
    expect(t.env.posted()).toHaveLength(5);
  });

  it("does not use the family fetches unless asked to", async () => {
    const t = familyEnv({ wanted: lease, titles: okTitles, player: good });
    await run(cfg, t.deps, { maxLoops: 1 });
    expect(t.env.logs[0]).toMatchObject({ evt: "start", families: "system" });
    expect(t.via).toEqual([]);
    expect(t.videos()).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(t.env.sleeps).toEqual([60_000, 60_000, 60_000, 60_000, 60_000]);
  });

  it("leaves out a family with no way out and keeps the full interval", async () => {
    const t = familyEnv(
      { wanted: lease, titles: okTitles },
      {
        healthz: (family) => {
          if (family === 6) throw new Error("network unreachable");
          return json({ ok: true });
        },
      },
    );
    await run(both, t.deps, { maxLoops: 1 });
    expect(t.events("family_rest")).toEqual([
      { evt: "family_rest", family: 6, why: "unreachable", minutes: 30 },
    ]);
    expect(t.events("families")).toEqual([{ evt: "families", active: [4] }]);
    expect(t.videos()).toEqual([4, 4, 4, 4, 4]);
    expect(t.env.sleeps).toEqual([60_000, 60_000, 60_000, 60_000, 60_000]);
  });

  it("lets the system pick when neither family has a way out", async () => {
    const t = familyEnv(
      { wanted: lease, titles: okTitles, player: good },
      { healthz: () => json({}, 503) },
    );
    await run(both, t.deps, { maxLoops: 1 });
    expect(t.events("family_rest")).toHaveLength(2);
    expect(t.youtube()).toEqual([]);
    expect(t.env.posted()).toHaveLength(5);
    expect(t.env.sleeps).toEqual([60_000, 60_000, 60_000, 60_000, 60_000]);
  });

  it("rests a family after three failed reads in a row and slows to one family's pace", async () => {
    const t = familyEnv(
      { wanted: lease, titles: okTitles },
      { player: (family) => (family === 6 ? json({}, 500) : good()) },
    );
    await run(both, t.deps, { maxLoops: 2 });
    // 4 6 4 6 4, then the third failure on 6, then IPv4 alone.
    expect(t.videos()).toEqual([4, 6, 4, 6, 4, 6, 4, 4, 4, 4]);
    expect(t.events("family_rest")).toEqual([
      { evt: "family_rest", family: 6, why: "errors", minutes: 30 },
    ]);
    expect(t.env.sleeps).toEqual([
      ...Array<number>(5).fill(30_000),
      ...Array<number>(5).fill(60_000),
    ]);
    expect(t.env.posted()).toHaveLength(7);
  });

  it("checks a rested family again after 30 minutes and takes it back", async () => {
    let leases = 0;
    let v6Up = false;
    const t = familyEnv(
      {
        // The first answer is an empty queue with a long wait, which moves the clock on.
        wanted: () =>
          ++leases === 1 ? json({ videos: [], retryAfter: 1000 + 1900 }) : json({ videos: ids }),
        titles: okTitles,
      },
      {
        healthz: (family) => {
          if (family === 6 && !v6Up) {
            v6Up = true;
            throw new Error("network unreachable");
          }
          return json({ ok: true });
        },
      },
    );
    await run(both, t.deps, { maxLoops: 2 });
    expect(t.events("families")).toEqual([
      { evt: "families", active: [4] },
      { evt: "families", active: [4, 6] },
    ]);
    // One check per family at the start, and one more for IPv6 once its rest was over.
    expect(t.via.filter((v) => v.kind === "healthz").map((v) => v.family)).toEqual([4, 6, 6]);
    expect(t.videos()).toEqual([4, 6, 4, 6, 4]);
    expect(t.env.sleeps).toEqual([1_900_000, 30_000, 30_000, 30_000, 30_000, 30_000]);
  });

  it("stops both families on a bot check and resumes on the family that was checked", async () => {
    const t = familyEnv(
      { wanted: lease, titles: okTitles },
      {
        // IPv6 is challenged until the fetcher has backed off once.
        player: (family) =>
          family === 6 && t.events("bot_check").length === 0 ? json(BOT) : good(),
      },
    );
    await run(both, t.deps, { maxLoops: 2 });
    expect(t.events("bot_check")).toEqual([{ evt: "bot_check", streak: 1, sleepSeconds: 1800 }]);
    // 4, then 6 is challenged: the batch is dropped and nothing is read for 30 minutes. The
    // next read is on 6 again, not on 4 in its place; only then does the alternation go on.
    expect(t.videos()).toEqual([4, 6, 6, 4, 6, 4, 6]);
    expect(t.youtube()).toEqual([4, 6, 4, 6, 4, 6]);
    expect(t.env.sleeps).toEqual([30_000, 1_800_000, ...Array<number>(5).fill(30_000)]);
    expect(t.env.posted()).toHaveLength(6);
  });

  it("keeps waiting on the checked family while it is still challenged", async () => {
    const t = familyEnv(
      { wanted: lease, titles: okTitles },
      { player: (family) => (family === 6 ? json(BOT) : good()) },
    );
    await run(both, t.deps, { maxLoops: 3 });
    // After the first check every batch starts on IPv6, is challenged and backs off longer.
    expect(t.videos()).toEqual([4, 6, 6, 6]);
    expect(t.env.sleeps).toEqual([30_000, 1_800_000, 3_600_000, 7_200_000]);
    expect(t.env.posted()).toHaveLength(1);
  });
});
