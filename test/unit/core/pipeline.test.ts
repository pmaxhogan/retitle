import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MIN_SPEECH_CHARS,
  prepare,
  runPipeline,
  runSupplied,
  type PipelineDeps,
} from "../../../src/pipeline.ts";
import type { CaptionTrack, SupplyData, VideoInfo } from "../../../src/types.ts";
import { sha256Hex } from "../../../src/util/hash.ts";
import { dearrowFetch, fakeLlm, fakeYouTube, PROVIDER, TRACK, videoInfo } from "./fakes.ts";

const ID = "dQw4w9WgXcQ";
const MIN = 60;
const DAY = 86400;

function deps(overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return {
    youtube: fakeYouTube(),
    llm: fakeLlm(),
    providers: [PROVIDER],
    fetchFn: dearrowFetch(404).fetchFn,
    dearrowApi: "https://dearrow.test",
    minViews: 0,
    ...overrides,
  };
}

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    logs.push(line);
  });
});
afterEach(() => vi.restoreAllMocks());

const none = (reason: string, detail: string, retryAfterSec: number) => ({
  kind: "none",
  reason,
  detail,
  retryAfterSec,
});

describe("runPipeline", () => {
  it("titles a video with no community title", async () => {
    const llm = fakeLlm();
    const youtube = fakeYouTube();
    const out = await runPipeline(ID, deps({ llm, youtube }));
    expect(out).toEqual({
      kind: "ok",
      title: "A Fine Title",
      language: "en",
      provider: "workers-ai",
      model: "m1",
      track: "asr",
    });
    expect(youtube.calls).toEqual(["player", "eligibility", "track", "transcript", "text"]);
    expect(llm.requests).toHaveLength(1);
    expect(llm.requests[0]?.req).toMatchObject({
      language: "en",
      lengthSeconds: 600,
      originalTitle: "Original Title",
      channel: "A Channel",
      keywords: ["one", "two"],
      description: "About things.",
      sampled: false,
    });
    expect(llm.requests[0]?.providers).toEqual([PROVIDER]);
  });

  it("asks DeArrow by prefix and passes minViews to the eligibility check", async () => {
    const dearrow = dearrowFetch(404);
    let seen = -1;
    const youtube = fakeYouTube();
    youtube.checkEligibility = (_info, opts) => {
      seen = opts.minViews;
      return { eligible: true };
    };
    await runPipeline(ID, deps({ fetchFn: dearrow.fetchFn, youtube, minViews: 500 }));
    expect(dearrow.calls).toEqual([
      `https://dearrow.test/api/branding/${(await sha256Hex(ID)).slice(0, 4)}`,
    ]);
    expect(seen).toBe(500);
  });

  it("fetches DeArrow and the player in parallel", async () => {
    let releasePlayer: () => void = () => undefined;
    const order: string[] = [];
    const youtube = fakeYouTube({
      player: () =>
        new Promise((resolve) => {
          order.push("player-start");
          releasePlayer = () => resolve({ kind: "ok", info: videoInfo(), client: "web" });
        }),
    });
    const fetchFn = (url: string) => {
      order.push("dearrow-start");
      void url;
      return Promise.resolve(new Response("", { status: 404 }));
    };
    const run = runPipeline(ID, deps({ youtube, fetchFn }));
    await vi.waitFor(() => expect(order).toEqual(["player-start", "dearrow-start"]));
    releasePlayer();
    expect((await run).kind).toBe("ok");
  });

  it("never generates when the community already has a title", async () => {
    const llm = fakeLlm();
    const fetchFn = () =>
      Promise.resolve(
        new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 1 }] } })),
      );
    expect(await runPipeline(ID, deps({ fetchFn, llm }))).toEqual(
      none("community", "community_title", DAY),
    );
    expect(llm.requests).toHaveLength(0);
  });

  it("never generates when DeArrow cannot be reached", async () => {
    const llm = fakeLlm();
    for (const status of [503, "throw"] as const) {
      const out = await runPipeline(ID, deps({ fetchFn: dearrowFetch(status).fetchFn, llm }));
      expect(out).toEqual(none("failed", "dearrow_unreachable", 5 * MIN));
    }
    expect(llm.requests).toHaveLength(0);
  });

  it("skips the community check when asked", async () => {
    const dearrow = dearrowFetch("throw");
    const out = await runPipeline(ID, deps({ fetchFn: dearrow.fetchFn, skipCommunityCheck: true }));
    expect(out.kind).toBe("ok");
    expect(dearrow.calls).toHaveLength(0);
  });

  it("reports a bot check as blocked", async () => {
    const youtube = fakeYouTube({ player: { kind: "bot_check" } });
    expect(await runPipeline(ID, deps({ youtube }))).toEqual({ kind: "blocked" });
  });

  it("treats an unavailable video as ineligible for a week", async () => {
    const youtube = fakeYouTube({
      player: { kind: "unavailable", status: "LOGIN_REQUIRED", reason: "private" },
    });
    expect(await runPipeline(ID, deps({ youtube }))).toEqual(
      none("ineligible", "LOGIN_REQUIRED", 7 * DAY),
    );
  });

  it("reports a player error as an error", async () => {
    const youtube = fakeYouTube({ player: { kind: "error", message: "http 500" } });
    expect(await runPipeline(ID, deps({ youtube }))).toEqual({
      kind: "error",
      message: "http 500",
    });
  });

  it("stops at an ineligible video with the module's own retry time", async () => {
    const youtube = fakeYouTube({
      eligibility: { eligible: false, reason: "music", retryAfterSec: 3 * DAY },
    });
    expect(await runPipeline(ID, deps({ youtube }))).toEqual(none("ineligible", "music", 3 * DAY));
    expect(youtube.calls).not.toContain("track");
  });

  it("says no_track when no caption track fits", async () => {
    const youtube = fakeYouTube({ track: null });
    expect(await runPipeline(ID, deps({ youtube }))).toEqual(
      none("no_transcript", "no_track", 15 * MIN),
    );
  });

  it("handles an empty and a failing transcript", async () => {
    expect(
      await runPipeline(ID, deps({ youtube: fakeYouTube({ transcript: { kind: "empty" } }) })),
    ).toEqual(none("no_transcript", "empty_track", 15 * MIN));
    expect(
      await runPipeline(
        ID,
        deps({ youtube: fakeYouTube({ transcript: { kind: "error", message: "timedtext 429" } }) }),
      ),
    ).toEqual({ kind: "error", message: "timedtext 429" });
  });

  it("declines a thin transcript without asking the model", async () => {
    const llm = fakeLlm();
    const youtube = fakeYouTube({
      text: { text: "um", speechChars: MIN_SPEECH_CHARS - 1, sampled: false },
    });
    expect(await runPipeline(ID, deps({ youtube, llm }))).toEqual(
      none("declined", "thin_transcript", 30 * DAY),
    );
    expect(llm.requests).toHaveLength(0);
  });

  it("accepts a transcript with exactly the minimum speech", async () => {
    const youtube = fakeYouTube({
      text: { text: "x".repeat(300), speechChars: MIN_SPEECH_CHARS, sampled: true },
    });
    const llm = fakeLlm();
    expect((await runPipeline(ID, deps({ youtube, llm }))).kind).toBe("ok");
    expect(llm.requests[0]?.req.sampled).toBe(true);
  });

  it("maps a model decline and a model failure", async () => {
    const declined = fakeLlm({
      kind: "declined",
      reason: "music",
      provider: "workers-ai",
      model: "m1",
    });
    expect(await runPipeline(ID, deps({ llm: declined }))).toEqual(
      none("declined", "music", 30 * DAY),
    );
    const failed = fakeLlm({ kind: "error", message: "all providers failed" });
    expect(await runPipeline(ID, deps({ llm: failed }))).toEqual(
      none("failed", "all providers failed", 5 * MIN),
    );
  });

  it("uses the track's own kind and language", async () => {
    const youtube = fakeYouTube({ track: { ...TRACK, languageCode: "de", kind: "manual" } });
    const llm = fakeLlm();
    const out = await runPipeline(ID, deps({ youtube, llm }));
    expect(out).toMatchObject({ kind: "ok", language: "de", track: "manual" });
    expect(llm.requests[0]?.req.language).toBe("de");
  });

  it("turns a thrown dependency into an error outcome instead of rejecting", async () => {
    const youtube = fakeYouTube();
    youtube.fetchPlayer = () => Promise.reject(new Error("socket closed"));
    expect(await runPipeline(ID, deps({ youtube }))).toEqual({
      kind: "error",
      message: "socket closed",
    });
    youtube.fetchPlayer = () => Promise.reject("odd");
    expect(await runPipeline(ID, deps({ youtube }))).toEqual({ kind: "error", message: "odd" });
  });
});

describe("generation log line", () => {
  function parsed(): Record<string, unknown> {
    expect(logs).toHaveLength(1);
    return JSON.parse(logs[0] ?? "{}") as Record<string, unknown>;
  }

  it("carries the outcome and model details for a success, never the video id", async () => {
    await runPipeline(ID, deps());
    const line = parsed();
    expect(line).toMatchObject({
      evt: "generate",
      outcome: "ok",
      provider: "workers-ai",
      model: "m1",
      track: "asr",
    });
    expect(typeof line["ms"]).toBe("number");
    expect(typeof line["chars"]).toBe("number");
    expect(logs.join("")).not.toContain(ID);
  });

  it("carries the reason for a none and no free text for an error", async () => {
    await runPipeline(ID, deps({ youtube: fakeYouTube({ track: null }) }));
    expect(parsed()).toMatchObject({ outcome: "none", reason: "no_transcript" });
    expect(parsed()["detail"]).toBeUndefined();
    logs.length = 0;
    await runPipeline(
      ID,
      deps({ youtube: fakeYouTube({ player: { kind: "error", message: "bad" } }) }),
    );
    expect(parsed()).toMatchObject({ outcome: "error" });
    expect(logs.join("")).not.toContain("bad");
  });

  it("is written once for a blocked run too", async () => {
    await runPipeline(ID, deps({ youtube: fakeYouTube({ player: { kind: "bot_check" } }) }));
    expect(parsed()).toMatchObject({ outcome: "blocked" });
  });

  it("holds nothing that identifies a caller", async () => {
    await runPipeline(ID, deps());
    expect(Object.keys(parsed()).sort()).toEqual(
      ["chars", "evt", "model", "ms", "outcome", "provider", "source", "track"].sort(),
    );
  });
});

describe("prepare", () => {
  it("returns what the preview shows when the model would be asked next", async () => {
    const out = await prepare(ID, deps());
    expect(out.kind).toBe("ready");
    if (out.kind !== "ready") return;
    expect(out.community).toBe("no");
    expect(out.info.title).toBe("Original Title");
    expect(out.track).toEqual(TRACK);
  });

  it("keeps the video info when it stops for a community title", async () => {
    const fetchFn = () =>
      Promise.resolve(
        new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 1 }] } })),
      );
    const out = await prepare(ID, deps({ fetchFn }));
    expect(out.kind).toBe("stop");
    expect(out.community).toBe("yes");
    expect(out.info?.title).toBe("Original Title");
  });

  it("marks a skipped community check", async () => {
    const out = await prepare(ID, deps({ skipCommunityCheck: true }));
    expect(out.community).toBe("skipped");
  });

  it("has no info when the player had nothing", async () => {
    const out = await prepare(
      ID,
      deps({ youtube: fakeYouTube({ player: { kind: "bot_check" } }) }),
    );
    expect(out.info).toBeUndefined();
  });
});

describe("runSupplied", () => {
  const video = {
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
    musicVideoType: null as string | null,
  };
  const supplied = (over: Partial<SupplyData & { video: typeof video }> = {}): SupplyData =>
    ({
      video,
      track: { languageCode: "de", kind: "manual" },
      segments: [{ tMs: 0, text: "hallo welt" }],
      ...over,
    }) as SupplyData;

  it("titles from supplied data without any YouTube request", async () => {
    const youtube = fakeYouTube();
    youtube.pickTrack = (tracks) => tracks[0] ?? null;
    const llm = fakeLlm();
    const out = await runSupplied(ID, supplied(), deps({ youtube, llm }));
    expect(out).toEqual({
      kind: "ok",
      title: "A Fine Title",
      language: "de",
      provider: "workers-ai",
      model: "m1",
      track: "manual",
    });
    // Overridden pickTrack is not recorded by the fake; no player or transcript call happens.
    expect(youtube.calls).toEqual(["eligibility", "text"]);
    expect(llm.requests[0]?.req).toMatchObject({
      language: "de",
      originalTitle: "Original Title",
      channel: "A Channel",
      keywords: ["one"],
      description: "About things.",
    });
  });

  it("builds a VideoInfo from the supply for the eligibility check", async () => {
    const youtube = fakeYouTube();
    let seen: VideoInfo | undefined;
    youtube.checkEligibility = (info) => {
      seen = info;
      return { eligible: true };
    };
    let tracks: CaptionTrack[] = [];
    youtube.pickTrack = (t) => {
      tracks = t;
      return t[0] ?? null;
    };
    await runSupplied(ID, supplied(), deps({ youtube }));
    expect(seen).toMatchObject({
      videoId: ID,
      title: "Original Title",
      lengthSeconds: 600,
      viewCount: 1000,
      isCrawlable: true,
      musicVideoType: null,
    });
    expect(tracks).toEqual([{ baseUrl: "", languageCode: "de", kind: "manual" }]);
  });

  it("passes the supplied music type to the eligibility check", async () => {
    const youtube = fakeYouTube();
    let seen: VideoInfo | undefined;
    youtube.checkEligibility = (info) => {
      seen = info;
      return { eligible: true };
    };
    const music = supplied({ video: { ...video, musicVideoType: "MUSIC_VIDEO_TYPE_ATV" } });
    await runSupplied(ID, music, deps({ youtube }));
    expect(seen?.musicVideoType).toBe("MUSIC_VIDEO_TYPE_ATV");
  });

  it("still asks DeArrow, and stops for a community title or an unreachable DeArrow", async () => {
    const llm = fakeLlm();
    const communityFetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 1 }] } })),
      );
    expect(await runSupplied(ID, supplied(), deps({ fetchFn: communityFetch, llm }))).toEqual(
      none("community", "community_title", DAY),
    );
    expect(
      await runSupplied(ID, supplied(), deps({ fetchFn: dearrowFetch(503).fetchFn, llm })),
    ).toEqual(none("failed", "dearrow_unreachable", 5 * MIN));
    expect(llm.requests).toHaveLength(0);
  });

  it("makes an unavailable video ineligible for a week, after the DeArrow check", async () => {
    const dearrow = dearrowFetch(404);
    const youtube = fakeYouTube();
    expect(
      await runSupplied(ID, { unavailable: true }, deps({ fetchFn: dearrow.fetchFn, youtube })),
    ).toEqual(none("ineligible", "unavailable", 7 * DAY));
    expect(dearrow.calls).toHaveLength(1);
    expect(youtube.calls).toEqual([]);
  });

  it("applies the eligibility rules to the supplied details", async () => {
    const youtube = fakeYouTube({
      eligibility: { eligible: false, reason: "unlisted", retryAfterSec: 7 * DAY },
    });
    expect(await runSupplied(ID, supplied(), deps({ youtube }))).toEqual(
      none("ineligible", "unlisted", 7 * DAY),
    );
  });

  it("reports no track and an empty track as no_transcript", async () => {
    const noTrack = supplied({ track: null, segments: [] });
    const youtube = fakeYouTube();
    youtube.pickTrack = () => null;
    expect(await runSupplied(ID, noTrack, deps({ youtube }))).toEqual(
      none("no_transcript", "no_track", 15 * MIN),
    );
    expect(await runSupplied(ID, supplied({ segments: [] }), deps())).toEqual(
      none("no_transcript", "empty_track", 15 * MIN),
    );
  });

  it("declines thin speech and maps model results like the server path", async () => {
    const thin = fakeYouTube({ text: { text: "um", speechChars: 5, sampled: false } });
    expect(await runSupplied(ID, supplied(), deps({ youtube: thin }))).toEqual(
      none("declined", "thin_transcript", 30 * DAY),
    );
    const failed = fakeLlm({ kind: "error", message: "down" });
    expect(await runSupplied(ID, supplied(), deps({ llm: failed }))).toEqual(
      none("failed", "down", 5 * MIN),
    );
  });

  it("logs the source as supplied, with no video id", async () => {
    await runSupplied(ID, supplied(), deps());
    const line = JSON.parse(logs[0] ?? "{}") as Record<string, unknown>;
    expect(line["source"]).toBe("supplied");
    expect(logs.join("")).not.toContain(ID);
  });

  it("logs the source as server for the server path", async () => {
    await runPipeline(ID, deps());
    expect((JSON.parse(logs[0] ?? "{}") as Record<string, unknown>)["source"]).toBe("server");
  });
});

describe("probe", () => {
  it("records whether YouTube answered the player request", async () => {
    const answered = async (player: Parameters<typeof fakeYouTube>[0]) => {
      const probe = { playerOk: false };
      await runPipeline(ID, deps({ youtube: fakeYouTube(player), probe }));
      return probe.playerOk;
    };
    expect(await answered({})).toBe(true);
    expect(
      await answered({ player: { kind: "unavailable", status: "ERROR", reason: "gone" } }),
    ).toBe(true);
    expect(await answered({ player: { kind: "bot_check" } })).toBe(false);
    expect(await answered({ player: { kind: "error", message: "5xx" } })).toBe(false);
  });

  it("is left alone by a supplied run", async () => {
    const probe = { playerOk: false };
    await runSupplied(ID, { unavailable: true }, deps({ probe }));
    expect(probe.playerOk).toBe(false);
  });
});
