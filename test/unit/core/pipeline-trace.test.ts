import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MIN_SPEECH_CHARS,
  runPipeline,
  runSupplied,
  type PipelineDeps,
} from "../../../src/pipeline.ts";
import type {
  LlmOutcome,
  LlmStep,
  PipelineOutcome,
  RunRecord,
  SupplyData,
  TranscriptSegment,
  VideoInfo,
} from "../../../src/types.ts";
import { checkEligibility } from "../../../src/youtube/eligibility.ts";
import { dearrowFetch, fakeLlm, fakeYouTube, PROVIDER, TRACK, videoInfo } from "./fakes.ts";

const ID = "dQw4w9WgXcQ";
const TITLE = "Original Title";
const CHANNEL = "A Channel";
const CHANNEL_ID = "UC123";
const SPEECH = "hello there ".repeat(40);

type Trace = { run?: RunRecord };

function deps(over: Partial<PipelineDeps> = {}): PipelineDeps {
  return {
    youtube: fakeYouTube(),
    llm: fakeLlm(),
    providers: [PROVIDER],
    fetchFn: dearrowFetch(404).fetchFn,
    dearrowApi: "https://dearrow.test",
    minViews: 0,
    ...over,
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

const communityFetch = () =>
  Promise.resolve(new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 1 }] } })));

async function traced(
  run: (d: PipelineDeps) => Promise<PipelineOutcome>,
  over: Partial<PipelineDeps> = {},
): Promise<{ outcome: PipelineOutcome; run: RunRecord }> {
  const trace: Trace = {};
  const outcome = await run(deps({ ...over, trace }));
  if (trace.run === undefined) throw new Error("the pipeline left no run record");
  return { outcome, run: trace.run };
}

/** Nothing about the video or what was read from it is in the record, anywhere. */
function expectNoDetails(run: RunRecord): void {
  expect(run.video).toBeUndefined();
  expect(run.transcript).toBeUndefined();
  const text = JSON.stringify(run);
  for (const secret of [TITLE, CHANNEL, CHANNEL_ID, "hello there", "Hello Supplier"]) {
    expect(text).not.toContain(secret);
  }
}

const STEP: LlmStep = {
  provider: "workers-ai",
  model: "m1",
  round: 1,
  ms: 12,
  inputTokens: 700,
  outputTokens: 14,
  result: "ok",
  answer: "{}",
};

const VIDEO = {
  title: TITLE,
  author: CHANNEL,
  channelId: CHANNEL_ID,
  lengthSeconds: 600,
  viewCount: 1000,
  keywords: ["one"],
  shortDescription: "About things.",
  isLive: false,
  isLiveContent: false,
  isUpcoming: false,
  isPrivate: false,
  isCrawlable: true as boolean | null,
  musicVideoType: null as string | null,
};
const supplied = (over: Partial<VideoInfo> & { segments?: TranscriptSegment[] } = {}) => {
  const { segments, ...video } = over;
  return {
    video: { ...VIDEO, ...video },
    track: { languageCode: "en", kind: "asr" },
    segments: segments ?? [{ tMs: 0, text: "Hello Supplier" }],
  } as unknown as SupplyData;
};
/** A YouTube fake that uses the real eligibility rules and takes the supplied track. */
function realRules() {
  const youtube = fakeYouTube();
  youtube.checkEligibility = checkEligibility;
  youtube.pickTrack = (tracks) => tracks[0] ?? null;
  return youtube;
}

describe("run record on the server's own path", () => {
  it("keeps the video, the transcript the model was given and the model's usage after a title", async () => {
    const llm = fakeLlm({
      kind: "ok",
      title: "A Fine Title",
      provider: "workers-ai",
      model: "m1",
      attempts: 1,
      inputTokens: 700,
      outputTokens: 14,
      steps: [STEP],
    });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { llm });
    expect(outcome.kind).toBe("ok");
    expect(run.community).toBe("no");
    expect(run.video).toEqual({
      title: TITLE,
      channel: CHANNEL,
      channelId: CHANNEL_ID,
      lengthSeconds: 600,
      viewCount: 1000,
    });
    expect(run.transcript).toEqual({
      text: SPEECH,
      speechChars: 480,
      sampled: false,
      language: "en",
      track: "asr",
    });
    expect(run.transcript?.text).toBe(llm.requests[0]?.req.transcript);
    expect(run.llm).toEqual({
      provider: "workers-ai",
      model: "m1",
      attempts: 1,
      inputTokens: 700,
      outputTokens: 14,
      steps: [STEP],
    });
    expect(run.msTotal).toBeGreaterThanOrEqual(0);
    expect(run.msRead).toBeGreaterThanOrEqual(0);
    expect(run.msRead).toBeLessThanOrEqual(run.msTotal);
    expect(run.msLlm).toBeGreaterThanOrEqual(0);
  });

  it("records a null view count and a sampled manual transcript as they are", async () => {
    const youtube = fakeYouTube({
      player: { kind: "ok", info: videoInfo({ viewCount: null }), client: "web" },
      track: { ...TRACK, languageCode: "de", kind: "manual" },
      text: { text: "x".repeat(300), speechChars: MIN_SPEECH_CHARS, sampled: true },
    });
    const { run } = await traced(runPipeline.bind(null, ID), { youtube });
    expect(run.video?.viewCount).toBeNull();
    expect(run.transcript).toMatchObject({ sampled: true, language: "de", track: "manual" });
  });

  it("marks the community check as skipped when it was skipped", async () => {
    const { run } = await traced(runPipeline.bind(null, ID), {
      skipCommunityCheck: true,
      fetchFn: dearrowFetch("throw").fetchFn,
    });
    expect(run.community).toBe("skipped");
    expect(run.video?.title).toBe(TITLE);
  });

  it("keeps the video, the transcript and the steps after a model decline", async () => {
    const llm = fakeLlm({
      kind: "declined",
      reason: "music",
      provider: "workers-ai",
      model: "m1",
      attempts: 1,
      steps: [{ ...STEP, result: "declined", note: "music" }],
    });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { llm });
    expect(outcome).toMatchObject({ kind: "none", reason: "declined", detail: "music" });
    expect(run.video?.title).toBe(TITLE);
    expect(run.transcript?.text).toBe(SPEECH);
    expect(run.llm).toMatchObject({ provider: "workers-ai", model: "m1", attempts: 1 });
    expect(run.llm?.steps?.[0]?.result).toBe("declined");
  });

  it("keeps the video, the transcript and the steps after a model failure, naming the last model tried", async () => {
    const steps: LlmStep[] = [
      { ...STEP, provider: "a", model: "am", result: "invalid", note: "single word" },
      { ...STEP, provider: "b", model: "bm", result: "error", note: "boom" },
    ];
    const llm = fakeLlm({
      kind: "error",
      message: "b failed: boom",
      attempts: 2,
      inputTokens: 5,
      outputTokens: 6,
      steps,
    });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { llm });
    expect(outcome).toMatchObject({ kind: "none", reason: "failed" });
    expect(run.video?.title).toBe(TITLE);
    expect(run.transcript?.text).toBe(SPEECH);
    expect(run.llm).toEqual({
      provider: "b",
      model: "bm",
      attempts: 2,
      inputTokens: 5,
      outputTokens: 6,
      steps,
    });
  });

  it("keeps the video and the transcript when the model call throws, with no usage", async () => {
    const llm = fakeLlm(() => {
      throw new Error("llm exploded");
    });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { llm });
    expect(outcome).toEqual({ kind: "error", message: "llm exploded" });
    expect(run.video?.title).toBe(TITLE);
    expect(run.transcript?.text).toBe(SPEECH);
    expect(run.llm).toBeUndefined();
  });

  it.each([
    ["no_track", { track: null }],
    ["empty_track", { transcript: { kind: "empty" as const } }],
  ])("keeps the video, and no transcript, for the stop %s", async (detail, over) => {
    const { outcome, run } = await traced(runPipeline.bind(null, ID), {
      youtube: fakeYouTube(over),
    });
    expect(outcome).toMatchObject({ kind: "none", reason: "no_transcript", detail });
    expect(run.video).toMatchObject({ title: TITLE, channel: CHANNEL, channelId: CHANNEL_ID });
    expect(run.transcript).toBeUndefined();
    expect(run.llm).toBeUndefined();
    expect(run.msLlm).toBeUndefined();
  });

  it("keeps the video, and no transcript, for a thin transcript", async () => {
    const llm = fakeLlm();
    const youtube = fakeYouTube({
      text: { text: "um", speechChars: MIN_SPEECH_CHARS - 1, sampled: false },
    });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { youtube, llm });
    expect(outcome).toMatchObject({ kind: "none", reason: "declined", detail: "thin_transcript" });
    expect(run.video?.title).toBe(TITLE);
    expect(run.transcript).toBeUndefined();
    expect(llm.requests).toHaveLength(0);
  });

  it("keeps the video, and no transcript, when the caption fetch fails", async () => {
    const youtube = fakeYouTube({ transcript: { kind: "error", message: "timedtext 429" } });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { youtube });
    expect(outcome).toEqual({ kind: "error", message: "timedtext 429" });
    expect(run.video?.title).toBe(TITLE);
    expect(run.transcript).toBeUndefined();
  });

  it("keeps nothing about a video with a community title, though the player answered", async () => {
    const llm = fakeLlm();
    const { outcome, run } = await traced(runPipeline.bind(null, ID), {
      fetchFn: communityFetch,
      llm,
    });
    expect(outcome).toMatchObject({ kind: "none", reason: "community" });
    expect(run.community).toBe("yes");
    expectNoDetails(run);
    expect(llm.requests).toHaveLength(0);
  });

  it("keeps nothing when DeArrow cannot be reached, though the player answered", async () => {
    const { outcome, run } = await traced(runPipeline.bind(null, ID), {
      fetchFn: dearrowFetch(503).fetchFn,
    });
    expect(outcome).toMatchObject({
      kind: "none",
      reason: "failed",
      detail: "dearrow_unreachable",
    });
    expect(run.community).toBe("unknown");
    expectNoDetails(run);
  });

  it.each([
    ["unlisted", { isCrawlable: false }],
    ["private", { isPrivate: true }],
    ["live", { isLive: true }],
    ["upcoming", { isUpcoming: true }],
    ["music", { musicVideoType: "MUSIC_VIDEO_TYPE_ATV" }],
    ["too_short", { lengthSeconds: 10 }],
    ["low_views", { viewCount: 3 }],
  ] as const)("keeps nothing about an ineligible video: %s", async (reason, over) => {
    const youtube = fakeYouTube({
      player: { kind: "ok", info: videoInfo(over), client: "web" },
    });
    youtube.checkEligibility = checkEligibility;
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { youtube, minViews: 100 });
    expect(outcome).toMatchObject({ kind: "none", reason: "ineligible", detail: reason });
    expectNoDetails(run);
    expect(youtube.calls).not.toContain("transcript");
  });

  it("keeps nothing about an unavailable video", async () => {
    const youtube = fakeYouTube({
      player: { kind: "unavailable", status: "LOGIN_REQUIRED", reason: "private" },
    });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { youtube });
    expect(outcome).toMatchObject({ kind: "none", reason: "ineligible" });
    expectNoDetails(run);
  });

  it("keeps nothing for a bot check", async () => {
    const youtube = fakeYouTube({ player: { kind: "bot_check" } });
    const { outcome, run } = await traced(runPipeline.bind(null, ID), { youtube });
    expect(outcome).toEqual({ kind: "blocked" });
    expectNoDetails(run);
  });

  it("keeps nothing for a player error, or a player that throws", async () => {
    const failing = fakeYouTube({ player: { kind: "error", message: "http 500" } });
    const first = await traced(runPipeline.bind(null, ID), { youtube: failing });
    expect(first.outcome).toEqual({ kind: "error", message: "http 500" });
    expectNoDetails(first.run);

    const throwing = fakeYouTube();
    throwing.fetchPlayer = () => Promise.reject(new Error("socket closed"));
    const second = await traced(runPipeline.bind(null, ID), { youtube: throwing });
    expect(second.outcome).toEqual({ kind: "error", message: "socket closed" });
    expectNoDetails(second.run);
  });
});

describe("run record on the supplied path", () => {
  const run = (supply: SupplyData) => (d: PipelineDeps) => runSupplied(ID, supply, d);

  it("keeps the supplied video, transcript and usage after a title", async () => {
    const llm = fakeLlm({
      kind: "ok",
      title: "A Fine Title",
      provider: "workers-ai",
      model: "m1",
      attempts: 1,
      steps: [STEP],
    });
    const out = await traced(run(supplied()), { youtube: realRules(), llm });
    expect(out.outcome.kind).toBe("ok");
    expect(out.run.community).toBe("no");
    expect(out.run.video).toMatchObject({ title: TITLE, channel: CHANNEL, channelId: CHANNEL_ID });
    expect(out.run.transcript).toMatchObject({ language: "en", track: "asr" });
    expect(out.run.transcript?.text).toBe(llm.requests[0]?.req.transcript);
    expect(out.run.llm?.steps).toEqual([STEP]);
  });

  it("keeps the video and no transcript for no_track and empty_track", async () => {
    const youtube = realRules();
    youtube.pickTrack = () => null;
    const noTrack = await traced(run(supplied()), { youtube });
    expect(noTrack.outcome).toMatchObject({ kind: "none", detail: "no_track" });
    expect(noTrack.run.video?.title).toBe(TITLE);
    expect(noTrack.run.transcript).toBeUndefined();

    const empty = await traced(run(supplied({ segments: [] })), { youtube: realRules() });
    expect(empty.outcome).toMatchObject({ kind: "none", detail: "empty_track" });
    expect(empty.run.video?.title).toBe(TITLE);
    expect(empty.run.transcript).toBeUndefined();
  });

  it("keeps the video for a thin transcript and for a model decline", async () => {
    const thin = realRules();
    thin.buildTranscriptText = () => ({ text: "um", speechChars: 2, sampled: false });
    const a = await traced(run(supplied()), { youtube: thin });
    expect(a.outcome).toMatchObject({ kind: "none", detail: "thin_transcript" });
    expect(a.run.video?.title).toBe(TITLE);
    expect(a.run.transcript).toBeUndefined();

    const llm = fakeLlm({
      kind: "declined",
      reason: "music",
      provider: "workers-ai",
      model: "m1",
      steps: [{ ...STEP, result: "declined" }],
    });
    const b = await traced(run(supplied()), { youtube: realRules(), llm });
    expect(b.outcome).toMatchObject({ kind: "none", reason: "declined", detail: "music" });
    expect(b.run.video?.title).toBe(TITLE);
    expect(b.run.transcript?.text).toBe(SPEECH);
  });

  it("keeps the video and the transcript for a model failure", async () => {
    const failure: LlmOutcome = {
      kind: "error",
      message: "all failed",
      attempts: 2,
      steps: [STEP],
    };
    const out = await traced(run(supplied()), { youtube: realRules(), llm: fakeLlm(failure) });
    expect(out.outcome).toMatchObject({ kind: "none", reason: "failed" });
    expect(out.run.video?.title).toBe(TITLE);
    expect(out.run.transcript?.text).toBe(SPEECH);
  });

  it("keeps nothing about an unlisted video, even though the supplier sent every detail", async () => {
    const youtube = realRules();
    const out = await traced(run(supplied({ isCrawlable: false })), { youtube });
    expect(out.outcome).toMatchObject({ kind: "none", reason: "ineligible", detail: "unlisted" });
    expectNoDetails(out.run);
  });

  it("keeps nothing about a private, live, upcoming, music, short or unpopular video", async () => {
    const cases: [string, Partial<VideoInfo>][] = [
      ["private", { isPrivate: true }],
      ["live", { isLive: true }],
      ["upcoming", { isUpcoming: true }],
      ["music", { musicVideoType: "MUSIC_VIDEO_TYPE_OMV" }],
      ["too_short", { lengthSeconds: 5 }],
      ["low_views", { viewCount: 1 }],
    ];
    for (const [reason, over] of cases) {
      const out = await traced(run(supplied(over)), { youtube: realRules(), minViews: 100 });
      expect(out.outcome).toMatchObject({ kind: "none", reason: "ineligible", detail: reason });
      expectNoDetails(out.run);
    }
  });

  it("keeps nothing for data that says the video is unavailable", async () => {
    const out = await traced(run({ unavailable: true }), { youtube: realRules() });
    expect(out.outcome).toMatchObject({ kind: "none", reason: "ineligible" });
    expectNoDetails(out.run);
  });

  it("keeps nothing for a community title or an unreachable DeArrow", async () => {
    const community = await traced(run(supplied()), {
      youtube: realRules(),
      fetchFn: communityFetch,
    });
    expect(community.outcome).toMatchObject({ kind: "none", reason: "community" });
    expect(community.run.community).toBe("yes");
    expectNoDetails(community.run);

    const unknown = await traced(run(supplied()), {
      youtube: realRules(),
      fetchFn: dearrowFetch("throw").fetchFn,
    });
    expect(unknown.outcome).toMatchObject({ kind: "none", detail: "dearrow_unreachable" });
    expect(unknown.run.community).toBe("unknown");
    expectNoDetails(unknown.run);
  });
});

describe("without a trace", () => {
  it("gives the same outcome and the same log line, on both paths", async () => {
    const lineOf = (): Record<string, unknown> => {
      const entry = JSON.parse(logs[logs.length - 1] ?? "{}") as Record<string, unknown>;
      return { ...entry, ms: 0 };
    };
    const server = await runPipeline(ID, deps());
    const serverLine = lineOf();
    const tracedServer = await runPipeline(ID, deps({ trace: {} }));
    expect(tracedServer).toEqual(server);
    expect(lineOf()).toEqual(serverLine);

    const sup = await runSupplied(ID, supplied(), deps({ youtube: realRules() }));
    const supLine = lineOf();
    const tracedSup = await runSupplied(ID, supplied(), deps({ youtube: realRules(), trace: {} }));
    expect(tracedSup).toEqual(sup);
    expect(lineOf()).toEqual(supLine);
  });

  it("does not throw on any stop when there is no trace", async () => {
    const youtube = fakeYouTube({ player: { kind: "bot_check" } });
    expect(await runPipeline(ID, deps({ youtube }))).toEqual({ kind: "blocked" });
  });

  it("puts no title, channel, id or transcript in the log line even with a trace", async () => {
    await traced(runPipeline.bind(null, ID));
    const line = logs.join("\n");
    for (const secret of [ID, TITLE, CHANNEL, CHANNEL_ID, "hello there"]) {
      expect(line).not.toContain(secret);
    }
  });

  it("records an empty run, with no details, when the pipeline throws before it learns anything", async () => {
    const youtube = fakeYouTube();
    youtube.fetchPlayer = () => Promise.reject(new Error("boom"));
    const trace: Trace = {};
    await runPipeline(ID, deps({ youtube, trace }));
    expect(trace.run).toMatchObject({ community: "unknown" });
    expectNoDetails(trace.run as RunRecord);
  });
});
