/**
 * Shared contracts between the modules. src/youtube and src/llm implement these
 * signatures; src/pipeline.ts and the HTTP layer only depend on this file, so each
 * part can be tested with fakes for the others.
 */

/** A fetch function, injected everywhere so tests never touch the network. */
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

// ---------------------------------------------------------------- YouTube

export interface CaptionTrack {
  baseUrl: string;
  /** BCP-47 code as YouTube reports it, e.g. "en", "de", "pt-BR". */
  languageCode: string;
  /** "asr" = automatic speech recognition, "manual" = uploaded by the creator. */
  kind: "asr" | "manual";
}

/** What one player request tells us about a video. Nothing here is trusted as a title source. */
export interface VideoInfo {
  videoId: string;
  title: string;
  author: string;
  channelId: string;
  lengthSeconds: number;
  viewCount: number | null;
  keywords: string[];
  shortDescription: string;
  /** Live right now. */
  isLive: boolean;
  /** Is or was a live stream. */
  isLiveContent: boolean;
  isUpcoming: boolean;
  isPrivate: boolean;
  /** False for unlisted videos. null when the field is missing (treated as not public). */
  isCrawlable: boolean | null;
  /** Set for music uploads (e.g. "MUSIC_VIDEO_TYPE_OMV"), else null. */
  musicVideoType: string | null;
  /**
   * A Short: at most three minutes long and square or taller. null when the video is short
   * enough to be one and its shape is not known.
   */
  isShort: boolean | null;
  captionTracks: CaptionTrack[];
}

export type PlayerResult =
  | { kind: "ok"; info: VideoInfo; client: string }
  /** Every client answered with the "confirm you're not a bot" check. Never a per-video fact. */
  | { kind: "bot_check" }
  /** The video itself cannot be played anonymously: private, removed, age-gated, members-only. */
  | { kind: "unavailable"; status: string; reason: string }
  | { kind: "error"; message: string };

export type IneligibleReason =
  | "private"
  | "unlisted"
  | "live"
  | "upcoming"
  | "music"
  | "too_short"
  | "shorts"
  /** Short enough to be a Short, and nothing said whether it is upright. */
  | "shape_unknown"
  | "low_views"
  | "unavailable";

export type Eligibility =
  { eligible: true } | { eligible: false; reason: IneligibleReason; retryAfterSec: number };

export interface TranscriptSegment {
  tMs: number;
  text: string;
}

export type TranscriptResult =
  | { kind: "ok"; segments: TranscriptSegment[] }
  /** The track exists but came back with no text (or only sound tags). */
  | { kind: "empty" }
  | { kind: "error"; message: string };

export interface TranscriptText {
  /** Cleaned text, sampled to the budget when the video is long. */
  text: string;
  /** Characters of real speech in the whole cleaned transcript, before sampling. */
  speechChars: number;
  sampled: boolean;
}

export interface YouTubeApi {
  fetchPlayer(videoId: string, fetchFn: FetchFn): Promise<PlayerResult>;
  checkEligibility(info: VideoInfo, opts: { minViews: number }): Eligibility;
  /** The track to title from, or null when the video has none. */
  pickTrack(tracks: CaptionTrack[]): CaptionTrack | null;
  fetchTranscript(track: CaptionTrack, fetchFn: FetchFn): Promise<TranscriptResult>;
  buildTranscriptText(
    segments: TranscriptSegment[],
    lengthSeconds: number,
    budgetChars?: number,
  ): TranscriptText;
}

// ---------------------------------------------------------------- LLM

export interface TitleRequest {
  transcript: string;
  sampled: boolean;
  /** Language of the speech (the caption track's code). The title is written in it. */
  language: string;
  lengthSeconds: number;
  /** Hints for the spelling of names only. Never a source of claims. */
  originalTitle: string;
  channel: string;
  keywords: string[];
  description: string;
}

export interface Completion {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface Provider {
  /** "workers-ai" or "anthropic". */
  name: string;
  model: string;
  complete(system: string, user: string, signal?: AbortSignal): Promise<Completion>;
}

/** One call to a model while a title was being written. */
export interface LlmStep {
  provider: string;
  model: string;
  /** 1 is the first answer, 2 the corrective retry. */
  round: number;
  ms: number;
  inputTokens?: number;
  outputTokens?: number;
  result: "ok" | "declined" | "invalid" | "error";
  /** Why the answer was refused, or the error. */
  note?: string;
  /** The model's answer, shortened. */
  answer?: string;
}

/** What the calls cost, whatever the verdict. */
export interface LlmUsage {
  attempts?: number;
  inputTokens?: number;
  outputTokens?: number;
  steps?: LlmStep[];
}

export type LlmOutcome =
  | ({
      kind: "ok";
      title: string;
      provider: string;
      model: string;
      attempts: number;
    } & LlmUsage)
  /** The model judged the transcript too thin to title (music, no speech, noise). */
  | ({ kind: "declined"; reason: string; provider: string; model: string } & LlmUsage)
  | ({ kind: "error"; message: string } & LlmUsage);

export interface LlmApi {
  /** Bumped whenever the prompt or validation changes in a way that should regenerate titles. */
  PROMPT_VERSION: number;
  generateTitle(req: TitleRequest, providers: Provider[]): Promise<LlmOutcome>;
}

// ---------------------------------------------------------------- Pipeline and store

/** Why a video has no generated title. "blocked" and "busy" are never stored per video. */
export type NoneReason = "community" | "ineligible" | "no_transcript" | "declined" | "failed";

export type PipelineOutcome =
  | {
      kind: "ok";
      title: string;
      language: string;
      provider: string;
      model: string;
      track: "asr" | "manual";
    }
  | { kind: "none"; reason: NoneReason; detail: string; retryAfterSec: number }
  /** YouTube answered with the bot check; the caller opens the breaker. */
  | { kind: "blocked" }
  /** A transient failure before any verdict (network, upstream 5xx). */
  | { kind: "error"; message: string };

/**
 * What one run learned, kept for the operator's console. `video` and `transcript` are only
 * set for a video that passed the eligibility check, so nothing about an unlisted or private
 * video is ever kept.
 */
export interface RunRecord {
  msTotal: number;
  /** The DeArrow check plus reading the video and its captions. */
  msRead: number;
  msLlm?: number;
  community: "no" | "yes" | "unknown" | "skipped";
  video?: {
    title: string;
    channel: string;
    channelId: string;
    lengthSeconds: number;
    viewCount: number | null;
  };
  transcript?: {
    /** Exactly what the model was given. */
    text: string;
    speechChars: number;
    sampled: boolean;
    language: string;
    track: "asr" | "manual";
  };
  llm?: { provider?: string; model?: string } & LlmUsage;
}

/** One row of the bucket a client downloads. */
export type BucketEntry = { title: string } | { none: true; retryAfter: number };

export interface BucketResponse {
  v: 1;
  /** Key: first 32 hex characters of SHA-256(videoId). */
  entries: Record<string, BucketEntry>;
}

export type GenerateResponse =
  | { status: "ok"; title: string }
  | { status: "none"; reason: NoneReason; retryAfter: number }
  | { status: "pending"; retryAfter: number }
  /** The server cannot read the video from YouTube now; a supplier may send the data. */
  | { status: "need"; retryAfter: number };

// ---------------------------------------------------------------- Supply

/** Roles a token can hold. Everyone may look up and generate; see docs/protocol.md. */
export type TokenRole = "reader" | "supplier" | "fetcher";

/** A video's details as a supplier read them from YouTube's player response. */
export interface SuppliedVideo {
  title: string;
  author: string;
  channelId: string;
  lengthSeconds: number;
  viewCount: number | null;
  keywords: string[];
  shortDescription: string;
  isLive: boolean;
  isLiveContent: boolean;
  isUpcoming: boolean;
  isPrivate: boolean;
  /** Required: copied faithfully from the response, which a client skips the video without. */
  isCrawlable: boolean;
  musicVideoType: string | null;
  /** Whether the video is a Short, when the supplier can tell; null when it did not say. */
  isShort: boolean | null;
}

/** What a supplier sends in place of the server's own YouTube requests. */
export type SupplyData =
  | { unavailable: true }
  | {
      unavailable?: false;
      video: SuppliedVideo;
      track: { languageCode: string; kind: "asr" | "manual" } | null;
      segments: TranscriptSegment[];
    };

/** Where a stored title came from. */
export type TitleSource = "server" | "supplied";
