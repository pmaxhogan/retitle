import type {
  BucketEntry,
  GenerateResponse,
  LlmStep,
  NoneReason,
  PipelineOutcome,
  RunRecord,
  TitleSource,
  TokenRole,
} from "../types.ts";

export interface GenLimits {
  genPerMin: number;
  genPerDay: number;
  publicGenPerAddressPerDay: number;
  /** Global: generations started per minute (each fetches from YouTube). */
  ytFetchPerMin: number;
  /** Global: generations started per UTC day. */
  dailyGenBudget: number;
  /** Global: estimated US dollars of Anthropic calls per UTC day (see `estimateCapCostUsd`). */
  dailyHaikuUsdCap: number;
  /** Per token, supplies per minute and per day. */
  supplyPerMin: number;
  supplyPerDay: number;
  /** Most videos the wanted queue holds. */
  wantedMax: number;
}

export interface LookupArgs {
  tokenHash: string | null;
  prefix: string;
  now: number;
  publicMode: boolean;
  readsPerMin: number;
}

export interface LookupResult {
  auth: "ok" | "unauthorized" | "rate_limited";
  entries: Record<string, BucketEntry>;
}

export interface BeginArgs {
  tokenHash: string | null;
  /** Salted daily hash of the client address; only used when there is no token. */
  addressHash: string | null;
  videoId: string;
  now: number;
  publicMode: boolean;
  limits: GenLimits;
}

export type BeginResult =
  | { kind: "unauthorized" }
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "cached"; response: GenerateResponse }
  | { kind: "inflight"; retryAfterSec: number }
  | { kind: "paused"; retryAfterSec: number }
  /** The server cannot read YouTube now: the video is queued and a supplier may send it. */
  | { kind: "need"; retryAfterSec: number }
  /** `canSupply`: the caller's token may send transcripts (it is given a head start). */
  | { kind: "go"; canSupply: boolean };

export type SupplyBeginResult =
  | { kind: "unauthorized" }
  /** A known token without the role, or a public-mode caller with no token. */
  | { kind: "forbidden" }
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "cached"; response: GenerateResponse }
  | { kind: "inflight"; retryAfterSec: number }
  | { kind: "paused"; retryAfterSec: number }
  | { kind: "go"; role: "supplier" | "fetcher" };

/** `plain`: the server is not waiting for this video, so a supply is ignored. */
export type SupplyBeginOutcome = SupplyBeginResult | { kind: "plain" };

export interface SupplyBeginArgs {
  tokenHash: string | null;
  videoId: string;
  now: number;
  publicMode: boolean;
  limits: GenLimits;
}

export interface FinishArgs {
  videoId: string;
  outcome: PipelineOutcome;
  now: number;
  promptVersion: number;
  /** Defaults to "server". */
  source?: TitleSource;
  /** Defaults to 5000; only used when a block queues the video. */
  wantedMax?: number;
  /** The caller's token may supply: a block queues the video with a head start for it. */
  canSupply?: boolean;
  /**
   * A supplier (not a fetcher) said the video is gone, could not tell whether a short video
   * is a Short, or found no caption track: keep the answer for one hour and keep the video
   * queued for a fetcher.
   */
  unconfirmed?: boolean;
  /** The server's own read of the player answered (not blocked): the breaker's streak ends. */
  playerOk?: boolean;
  /** Why the run happened, when the caller knows; otherwise the queue row says, else on demand. */
  origin?: WantedOrigin;
  /** What the run learned; kept for the operator's console. A block is never recorded. */
  run?: RunRecord;
}

/** What the caller answers with. A block is "need": the video waits for a supplier. */
export type FinishResult = GenerateResponse;

/** "admin": the operator asked for this video by hand; it is read before anything else. */
export type WantedOrigin = "admin" | "ondemand" | "push" | "feed";

export interface LeaseArgs {
  tokenHash: string | null;
  limit: number;
  now: number;
}

export interface LeaseResult {
  auth: "ok" | "unauthorized" | "forbidden";
  videos: string[];
}

export interface TokenInfo {
  id: string;
  label: string;
  role: TokenRole;
  createdAt: number;
  revokedAt: number | null;
}

export interface Stats {
  titles: {
    ok: number;
    none: Partial<Record<NoneReason, number>>;
    pending: number;
    /** Stored titles (ok rows) by where their transcript was read. */
    source: Record<TitleSource, number>;
  };
  wanted: { admin: number; ondemand: number; push: number; feed: number; leased: number };
  tokens: { active: number; revoked: number };
  breaker: { open: boolean; until: number; consecutive: number };
  today: DayCounts;
  yesterday: DayCounts;
  precompute: {
    channels: { manual: number; api: number };
    /** Channels whose hub subscription is currently verified. */
    hubLive: number;
    gone: number;
    googleTokens: number;
    /** Connected Google accounts whose last subscription pull failed. */
    googleFailing: number;
    /** The oldest "last pulled fine" of all connected accounts, to the hour; 0 with none. */
    googleOldestOkAt: number;
    /** Videos queued ahead of demand today. */
    queuedToday: number;
  };
}

/** Plain counts for one UTC day. `supplied`: captions sent by a phone or by a home fetcher. */
export interface DayCounts {
  generations: number;
  /** Estimated US dollars of Anthropic calls that reported tokens, the figure the cap uses. */
  haikuUsd: number;
  reads: number;
  supplied: { supplier: number; fetcher: number };
}

// ---------------------------------------------------------------- operator's console

/** The stored answer for a video, as the console shows it. */
export interface CurrentAnswer {
  status: "ok" | "none" | "pending";
  title: string | null;
  reason: string | null;
  detail: string | null;
  language: string | null;
  provider: string | null;
  model: string | null;
  track: string | null;
  source: string;
  attempts: number;
  retryAfter: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface VideoListRow extends CurrentAnswer {
  videoId: string;
  /** The latest recorded run; null for a video processed before runs were recorded. */
  run: {
    id: number;
    at: number;
    origin: string;
    originalTitle: string | null;
    channel: string | null;
    lengthSeconds: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    /** Estimate at list prices; null when a model it called has no listed price. */
    costUsd: number | null;
    msTotal: number | null;
    msLlm: number | null;
    llmAttempts: number | null;
    transcriptChars: number | null;
    sampled: boolean | null;
  } | null;
}

export interface VideoListArgs {
  limit: number;
  /** The `next` of the page before. */
  before?: string | null;
  status?: string | null;
  reason?: string | null;
  source?: string | null;
  q?: string | null;
}

export interface VideoList {
  videos: VideoListRow[];
  total: number;
  next: string | null;
}

export interface QueueRow {
  videoId: string;
  origin: string;
  notBefore: number;
  leasedUntil: number;
  attempts: number;
  createdAt: number;
}

export interface RunDetail {
  id: number;
  at: number;
  origin: string;
  source: string;
  outcome: "ok" | "none" | "error";
  reason: string | null;
  detail: string | null;
  title: string | null;
  community: string | null;
  promptVersion: number | null;
  /** null for a video that did not pass the eligibility check: nothing about it is kept. */
  video: {
    title: string;
    channel: string;
    channelId: string;
    lengthSeconds: number;
    viewCount: number | null;
  } | null;
  /** `text` is null once the retention period has passed. */
  transcript: {
    text: string | null;
    chars: number;
    speechChars: number;
    sampled: boolean;
    language: string;
    track: string;
  } | null;
  llm: {
    provider: string | null;
    model: string | null;
    attempts: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    /** Estimate at list prices; null when a model it called has no listed price. */
    costUsd: number | null;
    steps: LlmStep[];
  } | null;
  ms: { total: number | null; read: number | null; llm: number | null };
}

export interface VideoDetail {
  videoId: string;
  current: CurrentAnswer | null;
  queue: Omit<QueueRow, "videoId"> | null;
  runs: RunDetail[];
}

export type ForceResult =
  /** The caller runs the pipeline now and ends it with `finish`. */
  | { kind: "go" }
  /** The server may not read YouTube now; the video is first in line for a fetcher. */
  | { kind: "queued"; why: "breaker" | "pacing" }
  | { kind: "inflight" }
  /** The day's budget is used. */
  | { kind: "paused"; retryAfterSec: number }
  /** The queue holds nothing but asked-for videos, so there is no room to make. */
  | { kind: "full"; retryAfterSec: number };

export interface UsageDay {
  /** Start of the UTC day. */
  day: number;
  runs: number;
  ok: number;
  none: number;
  errors: number;
  supplied: number;
  inputTokens: number;
  outputTokens: number;
  /** Whole-run time of the runs that produced a title. */
  msP50: number | null;
  msP90: number | null;
  llmMsP50: number | null;
}

export interface UsageModel {
  provider: string;
  model: string;
  /** Runs that called this model at least once. */
  runs: number;
  /** Calls made to it, corrective retries included. */
  calls: number;
  /** Titles it wrote. */
  ok: number;
  /** Its own tokens: a run that fell back to another model is split between the two. */
  inputTokens: number;
  outputTokens: number;
  /** Estimate at list prices; null when the model has no listed price. */
  costUsd: number | null;
  /** Median model time of the runs whose title it wrote. */
  llmMsP50: number | null;
}

export interface Usage {
  days: UsageDay[];
  models: UsageModel[];
}

export interface PrecomputeLimits {
  /** Most channels the list holds. */
  channelsMax: number;
  /** Most push and feed videos newly queued per UTC day. */
  perDay: number;
  wantedMax: number;
}

export type ChannelSource = "manual" | "api";
