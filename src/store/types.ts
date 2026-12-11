import type { BucketEntry, GenerateResponse, NoneReason, PipelineOutcome } from "../types.ts";

export interface GenLimits {
  genPerMin: number;
  genPerDay: number;
  publicGenPerAddressPerDay: number;
  /** Global: generations started per minute (each fetches from YouTube). */
  ytFetchPerMin: number;
  /** Global: generations started per UTC day. */
  dailyGenBudget: number;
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
  | { kind: "go" };

export interface FinishArgs {
  videoId: string;
  outcome: PipelineOutcome;
  now: number;
  promptVersion: number;
}

export type FinishResult =
  { kind: "response"; response: GenerateResponse } | { kind: "paused"; retryAfterSec: number };

export interface TokenInfo {
  id: string;
  label: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface Stats {
  titles: { ok: number; none: Partial<Record<NoneReason, number>>; pending: number };
  tokens: { active: number; revoked: number };
  breaker: { open: boolean; until: number; consecutive: number };
  today: { generations: number; reads: number };
}
