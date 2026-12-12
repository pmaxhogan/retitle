import type {
  CaptionTrack,
  Eligibility,
  FetchFn,
  LlmApi,
  LlmOutcome,
  PlayerResult,
  Provider,
  TitleRequest,
  TranscriptResult,
  TranscriptText,
  VideoInfo,
  YouTubeApi,
} from "../../../src/types.ts";

export const TRACK: CaptionTrack = {
  baseUrl: "https://captions.test/t",
  languageCode: "en",
  kind: "asr",
};

export function videoInfo(overrides: Partial<VideoInfo> = {}): VideoInfo {
  return {
    videoId: "dQw4w9WgXcQ",
    title: "Original Title",
    author: "A Channel",
    channelId: "UC123",
    lengthSeconds: 600,
    viewCount: 1000,
    keywords: ["one", "two"],
    shortDescription: "About things.",
    isLive: false,
    isLiveContent: false,
    isUpcoming: false,
    isPrivate: false,
    isCrawlable: true,
    musicVideoType: null,
    isShort: false,
    captionTracks: [TRACK],
    ...overrides,
  };
}

export interface FakeYouTube extends YouTubeApi {
  calls: string[];
}

/** A YouTubeApi whose every step answers from the given overrides; records the call order. */
export function fakeYouTube(
  overrides: {
    player?: PlayerResult | (() => Promise<PlayerResult>);
    eligibility?: Eligibility;
    track?: CaptionTrack | null;
    transcript?: TranscriptResult;
    text?: TranscriptText;
  } = {},
): FakeYouTube {
  const calls: string[] = [];
  const player = overrides.player ?? { kind: "ok", info: videoInfo(), client: "web" };
  return {
    calls,
    async fetchPlayer() {
      calls.push("player");
      return typeof player === "function" ? player() : player;
    },
    checkEligibility() {
      calls.push("eligibility");
      return overrides.eligibility ?? { eligible: true };
    },
    pickTrack() {
      calls.push("track");
      return overrides.track === undefined ? TRACK : overrides.track;
    },
    async fetchTranscript() {
      calls.push("transcript");
      return overrides.transcript ?? { kind: "ok", segments: [{ tMs: 0, text: "hello there" }] };
    },
    buildTranscriptText() {
      calls.push("text");
      return (
        overrides.text ?? { text: "hello there ".repeat(40), speechChars: 480, sampled: false }
      );
    },
  };
}

export interface FakeLlm extends LlmApi {
  requests: { req: TitleRequest; providers: Provider[] }[];
}

export function fakeLlm(
  outcome: LlmOutcome | (() => LlmOutcome) = {
    kind: "ok",
    title: "A Fine Title",
    provider: "workers-ai",
    model: "m1",
    attempts: 1,
  },
): FakeLlm {
  const requests: { req: TitleRequest; providers: Provider[] }[] = [];
  return {
    PROMPT_VERSION: 7,
    requests,
    async generateTitle(req, providers) {
      requests.push({ req, providers });
      return typeof outcome === "function" ? outcome() : outcome;
    },
  };
}

export const PROVIDER: Provider = {
  name: "workers-ai",
  model: "m1",
  complete: () => Promise.resolve({ text: "x" }),
};

/** A DeArrow answer: 404 means "no community title". */
export function dearrowFetch(status: number | "throw" = 404): {
  fetchFn: FetchFn;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    fetchFn: (url) => {
      calls.push(url);
      if (status === "throw") return Promise.reject(new Error("offline"));
      return Promise.resolve(new Response("", { status }));
    },
  };
}
