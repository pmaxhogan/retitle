import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MIN_SPEECH_CHARS,
  prepare,
  runPipeline,
  type PipelineDeps,
} from "../../../src/pipeline.ts";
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
      ["chars", "evt", "model", "ms", "outcome", "provider", "track"].sort(),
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
