// Contracts between the precompute handlers and the storage layer.

import type { FetchFn } from "../types.ts";

export const DEFAULT_HUB_LEASE_SECONDS = 432_000;
export const DEFAULT_FEED_POLL_SECONDS = 43_200;

export interface PrecomputeStore {
  /** Random secret, created on first use; per-channel hub secrets and OAuth state derive from it. */
  getMasterKey(): Promise<string>;
  /** True when the invite token hash is valid, or when public mode lets anyone add channels. */
  checkInvite(tokenHash: string | null, publicMode: boolean): Promise<boolean>;
  /** The store enforces the overall channel cap; `dropped` counts ids it refused. */
  addChannels(
    ids: string[],
    source: "manual" | "api",
    now: number,
  ): Promise<{ added: number; total: number; dropped: number }>;
  hasChannel(id: string): Promise<boolean>;
  dueHubRenewals(now: number, limit: number): Promise<string[]>;
  markHubRequested(id: string, now: number): Promise<void>;
  markHubVerified(id: string, leaseUntil: number): Promise<void>;
  markHubGone(id: string): Promise<void>;
  dueFeedPolls(now: number, limit: number): Promise<string[]>;
  markFeedPolled(id: string, nextPollAt: number): Promise<void>;
  /** Removes api-sourced channels not seen for 30 days; returns their ids to unsubscribe. */
  expireChannels(now: number): Promise<string[]>;
  /** Returns how many videos were newly queued. */
  enqueueVideos(
    items: { videoId: string; notBefore: number }[],
    origin: "push" | "feed",
    now: number,
  ): Promise<number>;
  saveGoogleToken(row: { id: string; enc: string; manageHash: string; now: number }): Promise<void>;
  dueGoogleTokens(now: number, limit: number): Promise<{ id: string; enc: string }[]>;
  markGooglePulled(id: string, now: number, ok: boolean): Promise<void>;
  deleteGoogleToken(id: string): Promise<void>;
  findGoogleTokenByManageHash(hash: string): Promise<{ id: string; enc: string } | null>;
}

export interface PrecomputeConfig {
  /** Public https origin of this server, without a trailing slash. */
  origin: string;
  /** When true, anyone may add channels without an invite token. */
  publicMode: boolean;
  googleClientId?: string;
  googleClientSecret?: string;
  /** Base64 of 32 bytes; encrypts stored refresh tokens. */
  googleTokenKey?: string;
  hubLeaseSeconds: number;
  feedPollSeconds: number;
}

export interface PrecomputeDeps {
  store: PrecomputeStore;
  cfg: PrecomputeConfig;
  fetchFn: FetchFn;
  /** Epoch ms. */
  now(): number;
  /** Unguessable url-safe string of at least 16 characters. */
  randomId(): string;
  sha256Hex(text: string): Promise<string>;
  /** Structured log line; callers never put video or channel ids in it. */
  log(entry: Record<string, unknown>): void;
}

/** Google sign-in is available only when client id, secret and token key are all set. */
export function googleEnabled(cfg: PrecomputeConfig): boolean {
  return Boolean(cfg.googleClientId && cfg.googleClientSecret && cfg.googleTokenKey);
}
