import type {
  BucketEntry,
  GenerateResponse,
  NoneReason,
  PipelineOutcome,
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
  /** A supplier (not a fetcher) said the video is gone: keep it for one hour and keep it queued. */
  unconfirmed?: boolean;
  /** The server's own read of the player answered (not blocked): the breaker's streak ends. */
  playerOk?: boolean;
}

/** What the caller answers with. A block is "need": the video waits for a supplier. */
export type FinishResult = GenerateResponse;

export type WantedOrigin = "ondemand" | "push" | "feed";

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
  wanted: { ondemand: number; push: number; feed: number; leased: number };
  tokens: { active: number; revoked: number };
  breaker: { open: boolean; until: number; consecutive: number };
  today: { generations: number; reads: number };
  precompute: {
    channels: { manual: number; api: number };
    /** Channels whose hub subscription is currently verified. */
    hubLive: number;
    gone: number;
    googleTokens: number;
    /** Videos queued ahead of demand today. */
    queuedToday: number;
  };
}

export interface PrecomputeLimits {
  /** Most channels the list holds. */
  channelsMax: number;
  /** Most push and feed videos newly queued per UTC day. */
  perDay: number;
  wantedMax: number;
}

export type ChannelSource = "manual" | "api";
