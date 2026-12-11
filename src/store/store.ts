import { DurableObject } from "cloudflare:workers";

import type { Env } from "../env.ts";
import type {
  BucketEntry,
  GenerateResponse,
  NoneReason,
  TitleSource,
  TokenRole,
} from "../types.ts";
import { base64Url, sha256Hex, toHex, videoKey } from "../util/hash.ts";
import { breakerDuration, errorBackoff, leaseBackoff, noneBackoff } from "./backoff.ts";
import { migrate } from "./schema.ts";
import type {
  BeginArgs,
  BeginResult,
  ChannelSource,
  FinishArgs,
  FinishResult,
  GenLimits,
  LeaseArgs,
  LeaseResult,
  LookupArgs,
  LookupResult,
  PrecomputeLimits,
  Stats,
  SupplyBeginArgs,
  SupplyBeginOutcome,
  TokenInfo,
  WantedOrigin,
} from "./types.ts";

const MINUTE = 60;
const DAY = 86400;
const HOUR = 3600;

/** Coarse stamps keep a channel row from being matched to a token row written in the same call. */
const floorTo = (t: number, span: number): number => t - (t % span);
/** A pending row older than this belongs to a generation that died; anyone may take over. */
const PENDING_TTL = 60;
const INFLIGHT_RETRY = 10;
const DETAIL_MAX = 200;
const LABEL_MAX = 80;
/** How long a fetcher or the server's own tick keeps a wanted video to itself. */
const FETCHER_LEASE = 600;
const SERVER_LEASE = 120;
/** A wanted video that was leased this many times without an answer is given up on. */
const MAX_WANTED_ATTEMPTS = 6;
/** A caller that can supply is given this long to do so before a fetcher is sent for the video. */
const SUPPLY_HEAD_START = 120;
/** How long a supplier's word that a video is gone stands before someone else confirms it. */
const UNCONFIRMED_TTL = 3600;
const UNCONFIRMED = "unconfirmed";
const GAVE_UP_RETRY = 7 * DAY;
const MAX_LEASE = 20;
const NEED_RETRY_MIN = 30;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const CHANNEL_EXPIRY = 30 * DAY;
const EXPIRE_BATCH = 50;
const HUB_RENEW_AHEAD = DAY;
const HUB_REQUEST_SPACING = 3600;
const GOOGLE_PULL_INTERVAL = DAY;
const GOOGLE_MAX_FAILS = 14;
/** A push or feed video whose captions are not there yet is tried again, this many times. */
const MAX_CAPTION_ATTEMPTS = 5;
const NEED_RETRY_MAX = 300;

type TitleRow = {
  video_id: string;
  key: string;
  prefix: string;
  status: string;
  title: string | null;
  reason: string | null;
  detail: string | null;
  language: string | null;
  provider: string | null;
  model: string | null;
  track: string | null;
  prompt_version: number | null;
  attempts: number;
  retry_after: number | null;
  source: string;
  created_at: number;
  updated_at: number;
};

type Auth = { ok: true; tokenId: string | null; role: TokenRole | null } | { ok: false };

/** How long a client is told to wait before looking a queued video up again. */
function needRetry(seconds: number): number {
  return Math.min(Math.max(seconds, NEED_RETRY_MIN), NEED_RETRY_MAX);
}

/**
 * All state lives in this one object. Being single-threaded it is also the lock that stops
 * two callers generating the same video, the rate limiter and the circuit breaker.
 * Methods that hash await first and then run only synchronous SQL, so each decision is atomic.
 * Counters hold plain counts: no token, address or video id is ever stored next to another.
 */
export class Store extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    ctx.storage.transactionSync(() => migrate(sql));
  }

  // ------------------------------------------------------------------ reads

  async lookup(args: LookupArgs): Promise<LookupResult> {
    const sql = this.ctx.storage.sql;
    const auth = authenticate(sql, args.tokenHash, args.publicMode);
    if (!auth.ok) return { auth: "unauthorized", entries: {} };
    if (auth.tokenId !== null) {
      const key = `t:${auth.tokenId}:read:min`;
      const win = windowStart(args.now, MINUTE);
      if (counter(sql, key, win) >= args.readsPerMin) return { auth: "rate_limited", entries: {} };
      bump(sql, key, win);
    }
    bump(sql, "g:read:day", windowStart(args.now, DAY));

    const entries: Record<string, BucketEntry> = {};
    const rows = sql
      .exec<Pick<TitleRow, "key" | "status" | "title" | "retry_after">>(
        `SELECT key, status, title, retry_after FROM titles
         WHERE prefix = ? AND (status = 'ok' OR (status = 'none' AND retry_after > ?))`,
        args.prefix,
        args.now,
      )
      .toArray();
    for (const row of rows) {
      if (row.status === "ok" && row.title !== null) entries[row.key] = { title: row.title };
      else if (row.status === "none" && row.retry_after !== null) {
        entries[row.key] = { none: true, retryAfter: row.retry_after };
      }
    }
    return { auth: "ok", entries };
  }

  async peek(videoId: string, now: number): Promise<GenerateResponse | null> {
    const row = getRow(this.ctx.storage.sql, videoId);
    return row === null ? null : cachedResponse(row, now);
  }

  // ------------------------------------------------------------- generation

  async begin(args: BeginArgs): Promise<BeginResult> {
    const key = await videoKey(args.videoId);
    const sql = this.ctx.storage.sql;
    const { now, limits } = args;

    const auth = authenticate(sql, args.tokenHash, args.publicMode);
    if (!auth.ok) return { kind: "unauthorized" };

    const row = getRow(sql, args.videoId);
    if (row !== null) {
      const cached = cachedResponse(row, now);
      if (cached !== null) return { kind: "cached", response: cached };
      if (row.status === "pending" && now - row.updated_at < PENDING_TTL) {
        return { kind: "inflight", retryAfterSec: INFLIGHT_RETRY };
      }
    }

    const minute = windowStart(now, MINUTE);
    const day = windowStart(now, DAY);
    const callerLimits: { key: string; win: number; limit: number; span: number }[] =
      auth.tokenId !== null
        ? [
            {
              key: `t:${auth.tokenId}:gen:min`,
              win: minute,
              limit: limits.genPerMin,
              span: MINUTE,
            },
            { key: `t:${auth.tokenId}:gen:day`, win: day, limit: limits.genPerDay, span: DAY },
          ]
        : [
            {
              key: `a:${args.addressHash ?? "unknown"}:gen:day`,
              win: day,
              limit: limits.publicGenPerAddressPerDay,
              span: DAY,
            },
          ];
    for (const c of callerLimits) {
      if (counter(sql, c.key, c.win) >= c.limit) {
        return { kind: "rate_limited", retryAfterSec: c.win + c.span - now };
      }
    }

    // Nothing runs once the day's budget is gone, and a supplier's data costs from it too.
    if (counter(sql, "g:gen:day", day) >= limits.dailyGenBudget) {
      return { kind: "paused", retryAfterSec: day + DAY - now };
    }
    // The server cannot read YouTube right now (blocked, or pacing itself): queue the video
    // so a fetcher or a later tick reads it, and tell the caller it may supply it instead.
    // Queueing costs the caller's own limits, so it cannot be used to fill the queue.
    const until = kvNumber(sql, "breaker_until");
    const blocked = now < until;
    if (blocked || counter(sql, "g:yt:min", minute) >= limits.ytFetchPerMin) {
      for (const c of callerLimits) bump(sql, c.key, c.win);
      // A caller that can supply gets a head start so a fetcher does not read the same video.
      const head = canSupply(auth) ? SUPPLY_HEAD_START : 0;
      enqueue(sql, [args.videoId], "ondemand", now + head, now, limits.wantedMax);
      const wait = blocked ? until - now : minute + MINUTE - now;
      return { kind: "need", retryAfterSec: needRetry(wait) };
    }

    for (const c of callerLimits) bump(sql, c.key, c.win);
    bump(sql, "g:yt:min", minute);
    bump(sql, "g:gen:day", day);
    pruneCounters(sql, now);
    claim(sql, args.videoId, key, now);
    return { kind: "go", canSupply: canSupply(auth) };
  }

  /**
   * Like `begin`, for a supplier that sends the data itself: no YouTube pacing or breaker.
   * The data is only used for a video the server is waiting for; for any other the caller
   * gets `plain` and runs a normal generate request instead.
   */
  async beginSupply(args: SupplyBeginArgs): Promise<SupplyBeginOutcome> {
    const key = await videoKey(args.videoId);
    const sql = this.ctx.storage.sql;
    const { now, limits } = args;

    const auth = authenticate(sql, args.tokenHash, args.publicMode);
    if (!auth.ok) return { kind: "unauthorized" };
    if (auth.tokenId === null || (auth.role !== "supplier" && auth.role !== "fetcher")) {
      return { kind: "forbidden" };
    }
    if (sql.exec("SELECT 1 FROM wanted WHERE video_id = ?", args.videoId).toArray().length === 0) {
      return { kind: "plain" };
    }

    const row = getRow(sql, args.videoId);
    if (row !== null) {
      const cached = cachedResponse(row, now);
      // A supplier's "gone" is a hint; a fetcher's data replaces it.
      if (cached !== null && !(isUnconfirmed(row) && auth.role === "fetcher")) {
        return { kind: "cached", response: cached };
      }
      if (row.status === "pending" && now - row.updated_at < PENDING_TTL) {
        return { kind: "inflight", retryAfterSec: INFLIGHT_RETRY };
      }
    }

    const minute = windowStart(now, MINUTE);
    const day = windowStart(now, DAY);
    const perToken = [
      { key: `t:${auth.tokenId}:sup:min`, win: minute, limit: limits.supplyPerMin, span: MINUTE },
      { key: `t:${auth.tokenId}:sup:day`, win: day, limit: limits.supplyPerDay, span: DAY },
    ];
    for (const c of perToken) {
      if (counter(sql, c.key, c.win) >= c.limit) {
        return { kind: "rate_limited", retryAfterSec: c.win + c.span - now };
      }
    }
    if (counter(sql, "g:gen:day", day) >= limits.dailyGenBudget) {
      return { kind: "paused", retryAfterSec: day + DAY - now };
    }

    for (const c of perToken) bump(sql, c.key, c.win);
    bump(sql, "g:gen:day", day);
    pruneCounters(sql, now);
    claim(sql, args.videoId, key, now);
    return { kind: "go", role: auth.role };
  }

  async finish(args: FinishArgs): Promise<FinishResult> {
    const { videoId, outcome, now } = args;
    const source = args.source ?? "server";
    const key = await videoKey(videoId);
    const sql = this.ctx.storage.sql;
    const attempts = getRow(sql, videoId)?.attempts ?? 1;

    if (outcome.kind === "blocked") {
      // A block says nothing about this video, so the row goes and the breaker pauses
      // everyone. The video waits in the queue (its lease and attempt are given back)
      // for a supplier or for the breaker to close.
      sql.exec("DELETE FROM titles WHERE video_id = ? AND status = 'pending'", videoId);
      const consecutive = kvNumber(sql, "breaker_consecutive") + 1;
      const duration = breakerDuration(consecutive);
      setKv(sql, "breaker_consecutive", String(consecutive));
      setKv(sql, "breaker_until", String(now + duration));
      releaseWanted(sql, videoId, now);
      const head = args.canSupply === true ? SUPPLY_HEAD_START : 0;
      enqueue(sql, [videoId], "ondemand", now + head, now, args.wantedMax ?? DEFAULT_WANTED_MAX);
      return { status: "need", retryAfter: now + needRetry(duration) };
    }

    // A supplier's "gone" keeps the video queued so a fetcher or the server confirms it.
    const unconfirmed =
      args.unconfirmed === true && outcome.kind === "none" && outcome.reason === "ineligible";
    // A fresh upload often gets its captions later: precompute rows wait for them.
    const queued = sql
      .exec<{ origin: string; attempts: number }>(
        "SELECT origin, attempts FROM wanted WHERE video_id = ?",
        videoId,
      )
      .toArray()[0];
    const awaitCaptions =
      outcome.kind === "none" &&
      outcome.reason === "no_transcript" &&
      queued !== undefined &&
      queued.origin !== "ondemand" &&
      queued.attempts < MAX_CAPTION_ATTEMPTS;
    if (unconfirmed) {
      sql.exec(
        "UPDATE wanted SET not_before = ?, leased_until = 0 WHERE video_id = ?",
        now,
        videoId,
      );
    } else if (!awaitCaptions) {
      sql.exec("DELETE FROM wanted WHERE video_id = ?", videoId);
    }
    // Only a read of YouTube that was answered tells us the block has lifted.
    if (args.playerOk === true) setKv(sql, "breaker_consecutive", "0");
    switch (outcome.kind) {
      case "ok": {
        save(sql, videoId, key, now, attempts, {
          status: "ok",
          title: outcome.title,
          language: outcome.language,
          provider: outcome.provider,
          model: outcome.model,
          track: outcome.track,
          prompt_version: args.promptVersion,
          source,
        });
        return { status: "ok", title: outcome.title };
      }
      case "none": {
        if (unconfirmed) {
          return storeNone(
            sql,
            videoId,
            key,
            now,
            attempts,
            "ineligible",
            UNCONFIRMED,
            now + UNCONFIRMED_TTL,
            source,
          );
        }
        const retryAfter =
          now + Math.max(outcome.retryAfterSec, noneBackoff(outcome.reason, attempts));
        const stored = storeNone(
          sql,
          videoId,
          key,
          now,
          attempts,
          outcome.reason,
          outcome.detail,
          retryAfter,
          source,
        );
        if (awaitCaptions) {
          sql.exec(
            "UPDATE wanted SET not_before = ?, leased_until = 0 WHERE video_id = ?",
            retryAfter,
            videoId,
          );
        }
        return stored;
      }
      case "error": {
        const retryAfter = now + errorBackoff(attempts);
        return storeNone(
          sql,
          videoId,
          key,
          now,
          attempts,
          "failed",
          outcome.message,
          retryAfter,
          source,
        );
      }
    }
  }

  // ----------------------------------------------------------------- wanted

  /** Queues videos for a transcript the server could not read itself. Returns how many were added. */
  async enqueueWanted(
    videoIds: string[],
    origin: WantedOrigin,
    notBefore: number,
    now: number,
    max = DEFAULT_WANTED_MAX,
  ): Promise<number> {
    return enqueue(this.ctx.storage.sql, videoIds, origin, notBefore, now, max);
  }

  /** Reserves due videos for a fetcher (10 minutes). Only the `fetcher` role may call it. */
  async leaseWanted(args: LeaseArgs): Promise<LeaseResult> {
    const sql = this.ctx.storage.sql;
    if (args.tokenHash === null) return { auth: "unauthorized", videos: [] };
    const auth = authenticate(sql, args.tokenHash, false);
    if (!auth.ok) return { auth: "unauthorized", videos: [] };
    if (auth.role !== "fetcher") return { auth: "forbidden", videos: [] };
    await this.retireExhausted(args.now);
    const limit = Math.min(Math.max(Math.floor(args.limit), 1), MAX_LEASE);
    return { auth: "ok", videos: leaseDue(sql, args.now, limit, FETCHER_LEASE) };
  }

  /**
   * Videos for the server's own tick to read, when YouTube lets it: breaker closed and both
   * budgets with room. Each one is charged and marked pending, as if a caller had asked.
   */
  async serverBatch(
    now: number,
    limit: number,
    limits: Pick<GenLimits, "ytFetchPerMin" | "dailyGenBudget">,
  ): Promise<string[]> {
    const sql = this.ctx.storage.sql;
    await this.retireExhausted(now);
    if (now < kvNumber(sql, "breaker_until")) return [];
    // Half-open: the pause is over but no read has succeeded since, so probe with one video.
    const halfOpen = kvNumber(sql, "breaker_consecutive") > 0;
    const minute = windowStart(now, MINUTE);
    const day = windowStart(now, DAY);
    const room = Math.min(
      halfOpen ? 1 : Math.floor(limit),
      limits.ytFetchPerMin - counter(sql, "g:yt:min", minute),
      limits.dailyGenBudget - counter(sql, "g:gen:day", day),
    );
    if (room <= 0) return [];

    const leased = leaseDue(sql, now, room, SERVER_LEASE);
    const taken: string[] = [];
    for (const videoId of leased) {
      const key = await videoKey(videoId);
      const row = getRow(sql, videoId);
      if (row !== null && cachedResponse(row, now) !== null && !isUnconfirmed(row)) {
        sql.exec("DELETE FROM wanted WHERE video_id = ?", videoId);
        continue;
      }
      bump(sql, "g:yt:min", minute);
      bump(sql, "g:gen:day", day);
      claim(sql, videoId, key, now);
      taken.push(videoId);
    }
    pruneCounters(sql, now);
    return taken;
  }

  /** Hands videos back unread (their pending rows go, their leases and attempts are returned). */
  async release(videoIds: string[], now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (const videoId of videoIds) {
      sql.exec("DELETE FROM titles WHERE video_id = ? AND status = 'pending'", videoId);
      releaseWanted(sql, videoId, now);
    }
  }

  /** Wanted videos leased too many times without an answer become a long-lived "failed". */
  private async retireExhausted(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const gone = sql
      .exec<{ video_id: string }>(
        "DELETE FROM wanted WHERE attempts >= ? AND leased_until <= ? RETURNING video_id",
        MAX_WANTED_ATTEMPTS,
        now,
      )
      .toArray();
    for (const { video_id } of gone) {
      const key = await videoKey(video_id);
      const row = getRow(sql, video_id);
      if (row?.status === "ok") continue;
      storeNone(
        sql,
        video_id,
        key,
        now,
        row?.attempts ?? 0,
        "failed",
        "gave_up",
        now + GAVE_UP_RETRY,
        "server",
      );
    }
  }

  // ------------------------------------------------------------- precompute

  /** The secret hub secrets and OAuth state derive from; created on first use. */
  async getMasterKey(): Promise<string> {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{ value: string }>("SELECT value FROM kv WHERE key = 'master_key'")
      .toArray()[0];
    if (row !== undefined) return row.value;
    const key = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    setKv(sql, "master_key", key);
    return key;
  }

  /** Public mode lets anyone in; otherwise the hash must belong to a live token. */
  async checkInvite(tokenHash: string | null, publicMode: boolean): Promise<boolean> {
    return authenticate(this.ctx.storage.sql, tokenHash, publicMode).ok;
  }

  /**
   * Adds channels to the shared list. A repeat only refreshes last_seen_at (and a manual add
   * makes the channel permanent); a new channel past the cap is counted in `dropped`.
   */
  async addChannels(
    ids: string[],
    source: ChannelSource,
    now: number,
    max = DEFAULT_CHANNELS_MAX,
  ): Promise<{ added: number; total: number; dropped: number }> {
    const sql = this.ctx.storage.sql;
    let total = count(sql, "channels");
    let added = 0;
    let dropped = 0;
    const seen = floorTo(now, DAY);
    for (const id of new Set(ids)) {
      if (!CHANNEL_ID.test(id)) continue;
      const known = sql.exec("SELECT 1 FROM channels WHERE channel_id = ?", id).toArray().length;
      if (known > 0) {
        sql.exec(
          `UPDATE channels SET last_seen_at = ?, source = CASE WHEN ? = 'manual' THEN 'manual' ELSE source END
           WHERE channel_id = ?`,
          seen,
          source,
          id,
        );
      } else if (total >= max) {
        dropped++;
      } else {
        sql.exec(
          "INSERT INTO channels (channel_id, source, added_at, last_seen_at, next_poll_at) VALUES (?, ?, ?, ?, ?)",
          id,
          source,
          seen,
          seen,
          now,
        );
        total++;
        added++;
      }
    }
    return { added, total, dropped };
  }

  async hasChannel(id: string): Promise<boolean> {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM channels WHERE channel_id = ?", id).toArray()
        .length > 0
    );
  }

  /** Channels whose hub lease ends within a day and that were not asked in the last hour. */
  async dueHubRenewals(now: number, limit: number): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ channel_id: string }>(
        `SELECT channel_id FROM channels
         WHERE hub_gone = 0 AND hub_lease_until < ? AND hub_requested_at < ?
         ORDER BY hub_requested_at, channel_id LIMIT ?`,
        now + HUB_RENEW_AHEAD,
        now - HUB_REQUEST_SPACING,
        limit,
      )
      .toArray()
      .map((r) => r.channel_id);
  }

  async markHubRequested(id: string, now: number): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE channels SET hub_requested_at = ? WHERE channel_id = ?",
      now,
      id,
    );
  }

  async markHubVerified(id: string, leaseUntil: number): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE channels SET hub_lease_until = ? WHERE channel_id = ?",
      leaseUntil,
      id,
    );
  }

  async markHubGone(id: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE channels SET hub_gone = 1 WHERE channel_id = ?", id);
  }

  async dueFeedPolls(now: number, limit: number): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ channel_id: string }>(
        `SELECT channel_id FROM channels WHERE hub_gone = 0 AND next_poll_at <= ?
         ORDER BY next_poll_at, channel_id LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map((r) => r.channel_id);
  }

  async markFeedPolled(id: string, nextPollAt: number): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE channels SET next_poll_at = ? WHERE channel_id = ?",
      nextPollAt,
      id,
    );
  }

  /** Drops api-sourced channels nobody has re-listed for 30 days; returns them to unsubscribe. */
  async expireChannels(now: number): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ channel_id: string }>(
        `DELETE FROM channels WHERE channel_id IN (
           SELECT channel_id FROM channels WHERE source = 'api' AND last_seen_at < ?
           ORDER BY last_seen_at, channel_id LIMIT ?)
         RETURNING channel_id`,
        now - CHANNEL_EXPIRY,
        EXPIRE_BATCH,
      )
      .toArray()
      .map((r) => r.channel_id);
  }

  /** Queues new uploads ahead of demand, within a daily cap. Returns how many were newly queued. */
  async enqueueVideos(
    items: { videoId: string; notBefore: number }[],
    origin: "push" | "feed",
    now: number,
    limits: Pick<PrecomputeLimits, "perDay" | "wantedMax">,
  ): Promise<number> {
    const sql = this.ctx.storage.sql;
    const day = windowStart(now, DAY);
    let queued = 0;
    for (const item of items) {
      if (counter(sql, "g:pre:day", day) >= limits.perDay) break;
      if (enqueue(sql, [item.videoId], origin, item.notBefore, now, limits.wantedMax) > 0) {
        bump(sql, "g:pre:day", day);
        queued++;
      }
    }
    return queued;
  }

  async saveGoogleToken(row: {
    id: string;
    enc: string;
    manageHash: string;
    now: number;
  }): Promise<void> {
    const hour = floorTo(row.now, HOUR);
    this.ctx.storage.sql.exec(
      `INSERT INTO google_tokens (id, enc, manage_hash, created_at, last_pull_at, last_ok_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      row.id,
      row.enc,
      row.manageHash,
      hour,
      hour,
      hour,
    );
  }

  async dueGoogleTokens(now: number, limit: number): Promise<{ id: string; enc: string }[]> {
    return this.ctx.storage.sql
      .exec<{ id: string; enc: string }>(
        "SELECT id, enc FROM google_tokens WHERE last_pull_at < ? ORDER BY last_pull_at, id LIMIT ?",
        now - GOOGLE_PULL_INTERVAL,
        limit,
      )
      .toArray();
  }

  /** A failed pull is retried next day; after two weeks of failures the token is dropped. */
  async markGooglePulled(id: string, now: number, ok: boolean): Promise<void> {
    const sql = this.ctx.storage.sql;
    const hour = floorTo(now, HOUR);
    if (ok) {
      sql.exec(
        "UPDATE google_tokens SET last_pull_at = ?, last_ok_at = ?, fails = 0 WHERE id = ?",
        hour,
        hour,
        id,
      );
      return;
    }
    sql.exec("UPDATE google_tokens SET last_pull_at = ?, fails = fails + 1 WHERE id = ?", hour, id);
    sql.exec("DELETE FROM google_tokens WHERE id = ? AND fails >= ?", id, GOOGLE_MAX_FAILS);
  }

  async deleteGoogleToken(id: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM google_tokens WHERE id = ?", id);
  }

  async findGoogleTokenByManageHash(hash: string): Promise<{ id: string; enc: string } | null> {
    return (
      this.ctx.storage.sql
        .exec<{ id: string; enc: string }>(
          "SELECT id, enc FROM google_tokens WHERE manage_hash = ?",
          hash,
        )
        .toArray()[0] ?? null
    );
  }

  /** A fixed-window counter for callers with no token: true while `key` is within `limit`. */
  async hit(
    key: string,
    spanSec: number,
    limit: number,
    now: number,
  ): Promise<{ ok: boolean; retryAfterSec: number }> {
    const sql = this.ctx.storage.sql;
    const win = windowStart(now, spanSec);
    if (counter(sql, key, win) >= limit) return { ok: false, retryAfterSec: win + spanSec - now };
    bump(sql, key, win);
    return { ok: true, retryAfterSec: 0 };
  }

  // ----------------------------------------------------------------- tokens

  async createToken(
    label: string,
    now: number,
    role: TokenRole = "reader",
  ): Promise<{ id: string; token: string }> {
    const sql = this.ctx.storage.sql;
    const id = `tk_${toHex(crypto.getRandomValues(new Uint8Array(6)))}`;
    const token = `rt_${base64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
    sql.exec(
      "INSERT INTO tokens (id, hash, label, role, created_at) VALUES (?, ?, ?, ?, ?)",
      id,
      await sha256Hex(token),
      label.slice(0, LABEL_MAX),
      role,
      now,
    );
    return { id, token };
  }

  async listTokens(): Promise<TokenInfo[]> {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        label: string;
        role: string;
        created_at: number;
        revoked_at: number | null;
      }>("SELECT id, label, role, created_at, revoked_at FROM tokens ORDER BY created_at, id")
      .toArray()
      .map((r) => ({
        id: r.id,
        label: r.label,
        role: r.role as TokenRole,
        createdAt: r.created_at,
        revokedAt: r.revoked_at,
      }));
  }

  /** True when the token exists. Takes effect on the token's next request. */
  async setTokenRole(id: string, role: TokenRole): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ id: string }>("SELECT id FROM tokens WHERE id = ?", id).toArray()[0];
    if (row === undefined) return false;
    sql.exec("UPDATE tokens SET role = ? WHERE id = ?", role, id);
    return true;
  }

  /** True when the token exists (it is revoked afterwards; an earlier revocation time is kept). */
  async revokeToken(id: string, now: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ id: string }>("SELECT id FROM tokens WHERE id = ?", id).toArray()[0];
    if (row === undefined) return false;
    sql.exec("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", now, id);
    return true;
  }

  // ------------------------------------------------------------------ admin

  async stats(now: number): Promise<Stats> {
    const sql = this.ctx.storage.sql;
    const stats: Stats = {
      titles: { ok: 0, none: {}, pending: 0, source: { server: 0, supplied: 0 } },
      wanted: { ondemand: 0, push: 0, feed: 0, leased: 0 },
      tokens: { active: 0, revoked: 0 },
      breaker: { open: false, until: 0, consecutive: 0 },
      today: { generations: 0, reads: 0 },
      precompute: {
        channels: { manual: 0, api: 0 },
        hubLive: 0,
        gone: 0,
        googleTokens: 0,
        queuedToday: 0,
      },
    };
    const groups = sql
      .exec<{ status: string; reason: string | null; source: string; n: number }>(
        "SELECT status, reason, source, COUNT(*) AS n FROM titles GROUP BY status, reason, source",
      )
      .toArray();
    for (const g of groups) {
      if (g.status === "ok") {
        stats.titles.ok += g.n;
        stats.titles.source[g.source as TitleSource] += g.n;
      } else if (g.status === "pending") stats.titles.pending += g.n;
      else if (g.reason !== null) {
        const reason = g.reason as NoneReason;
        stats.titles.none[reason] = (stats.titles.none[reason] ?? 0) + g.n;
      }
    }
    const queued = sql
      .exec<{ origin: string; n: number; leased: number }>(
        `SELECT origin, COUNT(*) AS n, COALESCE(SUM(leased_until > ?), 0) AS leased
         FROM wanted GROUP BY origin`,
        now,
      )
      .toArray();
    for (const q of queued) {
      if (q.origin === "ondemand" || q.origin === "push" || q.origin === "feed") {
        stats.wanted[q.origin] = q.n;
      }
      stats.wanted.leased += q.leased;
    }
    const tokens = sql
      .exec<{ active: number; revoked: number }>(
        `SELECT COALESCE(SUM(revoked_at IS NULL), 0) AS active,
                COALESCE(SUM(revoked_at IS NOT NULL), 0) AS revoked FROM tokens`,
      )
      .one();
    stats.tokens = { active: tokens.active, revoked: tokens.revoked };
    const until = kvNumber(sql, "breaker_until");
    stats.breaker = {
      open: now < until,
      until,
      consecutive: kvNumber(sql, "breaker_consecutive"),
    };
    const day = windowStart(now, DAY);
    for (const c of sql
      .exec<{ source: string; n: number }>(
        "SELECT source, COUNT(*) AS n FROM channels GROUP BY source",
      )
      .toArray()) {
      if (c.source === "manual" || c.source === "api") stats.precompute.channels[c.source] = c.n;
    }
    stats.precompute.hubLive = sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM channels WHERE hub_gone = 0 AND hub_lease_until > ?",
        now,
      )
      .one().n;
    stats.precompute.gone = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM channels WHERE hub_gone = 1")
      .one().n;
    stats.precompute.googleTokens = count(sql, "google_tokens");
    stats.precompute.queuedToday = counter(sql, "g:pre:day", day);
    stats.today = {
      generations: counter(sql, "g:gen:day", day),
      reads: counter(sql, "g:read:day", day),
    };
    return stats;
  }

  async purge(videoId: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const existed =
      getRow(sql, videoId) !== null ||
      sql.exec("SELECT 1 FROM wanted WHERE video_id = ?", videoId).toArray().length > 0;
    sql.exec("DELETE FROM titles WHERE video_id = ?", videoId);
    sql.exec("DELETE FROM wanted WHERE video_id = ?", videoId);
    return existed;
  }
}

// ---------------------------------------------------------------- helpers

function windowStart(now: number, span: number): number {
  return now - (now % span);
}

function authenticate(sql: SqlStorage, tokenHash: string | null, publicMode: boolean): Auth {
  if (tokenHash === null) {
    return publicMode ? { ok: true, tokenId: null, role: null } : { ok: false };
  }
  const row = sql
    .exec<{ id: string; role: string }>(
      "SELECT id, role FROM tokens WHERE hash = ? AND revoked_at IS NULL",
      tokenHash,
    )
    .toArray()[0];
  return row === undefined
    ? { ok: false }
    : { ok: true, tokenId: row.id, role: row.role as TokenRole };
}

/** Whether a caller's token may send transcripts (so it is given a head start on queued videos). */
function canSupply(auth: Auth): boolean {
  return auth.ok && auth.tokenId !== null && (auth.role === "supplier" || auth.role === "fetcher");
}

function isUnconfirmed(row: TitleRow): boolean {
  return row.status === "none" && row.detail === UNCONFIRMED;
}

function getRow(sql: SqlStorage, videoId: string): TitleRow | null {
  return (
    sql.exec<TitleRow>("SELECT * FROM titles WHERE video_id = ?", videoId).toArray()[0] ?? null
  );
}

/** The client-facing answer for a settled row (ok, or none that has not expired). */
function cachedResponse(row: TitleRow, now: number): GenerateResponse | null {
  if (row.status === "ok" && row.title !== null) return { status: "ok", title: row.title };
  if (row.status === "none" && row.retry_after !== null && row.retry_after > now) {
    return {
      status: "none",
      reason: (row.reason ?? "failed") as NoneReason,
      retryAfter: row.retry_after,
    };
  }
  return null;
}

function count(sql: SqlStorage, table: "channels" | "google_tokens"): number {
  return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
}

function counter(sql: SqlStorage, key: string, win: number): number {
  const row = sql
    .exec<{ count: number }>("SELECT count FROM counters WHERE key = ? AND win = ?", key, win)
    .toArray()[0];
  return row?.count ?? 0;
}

function bump(sql: SqlStorage, key: string, win: number): void {
  sql.exec(
    `INSERT INTO counters (key, win, count) VALUES (?, ?, 1)
     ON CONFLICT (key, win) DO UPDATE SET count = count + 1`,
    key,
    win,
  );
}

/** Drops old windows, at most once an hour. */
function pruneCounters(sql: SqlStorage, now: number): void {
  if (now - kvNumber(sql, "pruned_at") < 3600) return;
  sql.exec("DELETE FROM counters WHERE win < ?", now - 2 * DAY);
  setKv(sql, "pruned_at", String(now));
}

function kvNumber(sql: SqlStorage, key: string): number {
  const row = sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray()[0];
  const n = Number(row?.value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function setKv(sql: SqlStorage, key: string, value: string): void {
  sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", key, value);
}

type Settled = Partial<
  Pick<
    TitleRow,
    | "status"
    | "title"
    | "reason"
    | "detail"
    | "language"
    | "provider"
    | "model"
    | "track"
    | "prompt_version"
    | "retry_after"
    | "source"
  >
>;

function save(
  sql: SqlStorage,
  videoId: string,
  key: string,
  now: number,
  attempts: number,
  fields: Settled & { status: string },
): void {
  sql.exec(
    `INSERT INTO titles (video_id, key, prefix, status, title, reason, detail, language, provider,
       model, track, prompt_version, attempts, retry_after, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (video_id) DO UPDATE SET status = excluded.status, title = excluded.title,
       reason = excluded.reason, detail = excluded.detail, language = excluded.language,
       provider = excluded.provider, model = excluded.model, track = excluded.track,
       prompt_version = excluded.prompt_version, retry_after = excluded.retry_after,
       source = excluded.source, updated_at = excluded.updated_at`,
    videoId,
    key,
    key.slice(0, 4),
    fields.status,
    fields.title ?? null,
    fields.reason ?? null,
    fields.detail ?? null,
    fields.language ?? null,
    fields.provider ?? null,
    fields.model ?? null,
    fields.track ?? null,
    fields.prompt_version ?? null,
    attempts,
    fields.retry_after ?? null,
    fields.source ?? "server",
    now,
    now,
  );
}

function storeNone(
  sql: SqlStorage,
  videoId: string,
  key: string,
  now: number,
  attempts: number,
  reason: NoneReason,
  detail: string,
  retryAfter: number,
  source: TitleSource,
): FinishResult {
  save(sql, videoId, key, now, attempts, {
    status: "none",
    reason,
    detail: detail.slice(0, DETAIL_MAX),
    retry_after: retryAfter,
    source,
  });
  return { status: "none", reason, retryAfter };
}

// ----------------------------------------------------------- queue helpers

const DEFAULT_WANTED_MAX = 5000;
const DEFAULT_CHANNELS_MAX = 5000;

/** Marks a video as being generated now by whoever called. */
function claim(sql: SqlStorage, videoId: string, key: string, now: number): void {
  sql.exec(
    `INSERT INTO titles (video_id, key, prefix, status, attempts, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 1, ?, ?)
     ON CONFLICT (video_id) DO UPDATE SET status = 'pending', title = NULL, reason = NULL,
       detail = NULL, retry_after = NULL, attempts = attempts + 1, updated_at = excluded.updated_at`,
    videoId,
    key,
    key.slice(0, 4),
    now,
    now,
  );
}

/**
 * Adds videos to the queue unless they are queued, being generated, or already have an
 * answer. When the queue is full an on-demand video makes room by evicting the oldest push
 * or feed one; push and feed videos are dropped instead.
 */
function enqueue(
  sql: SqlStorage,
  videoIds: string[],
  origin: WantedOrigin,
  notBefore: number,
  now: number,
  max: number,
): number {
  let added = 0;
  for (const videoId of videoIds) {
    if (sql.exec("SELECT 1 FROM wanted WHERE video_id = ?", videoId).toArray().length > 0) continue;
    const row = getRow(sql, videoId);
    if (row !== null) {
      if (cachedResponse(row, now) !== null) continue;
      if (row.status === "pending" && now - row.updated_at < PENDING_TTL) continue;
    }
    const size = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM wanted").one().n;
    if (size >= max) {
      if (origin !== "ondemand") continue;
      const victim = sql
        .exec<{ video_id: string }>(
          "SELECT video_id FROM wanted WHERE origin != 'ondemand' ORDER BY created_at, video_id LIMIT 1",
        )
        .toArray()[0];
      if (victim === undefined) continue;
      sql.exec("DELETE FROM wanted WHERE video_id = ?", victim.video_id);
    }
    sql.exec(
      `INSERT INTO wanted (video_id, origin, not_before, leased_until, attempts, created_at)
       VALUES (?, ?, ?, 0, 0, ?)`,
      videoId,
      origin,
      notBefore,
      now,
    );
    added++;
  }
  return added;
}

/**
 * Leases up to `limit` due videos, on-demand ones first and oldest first. A lease that ends
 * without an answer leaves the video due again only after 10 min x 2^(attempts - 1), so a
 * client that keeps no memory of what it refused cannot be asked for the same video in a loop.
 */
function leaseDue(sql: SqlStorage, now: number, limit: number, leaseSec: number): string[] {
  const due = sql
    .exec<{ video_id: string; attempts: number }>(
      `SELECT video_id, attempts FROM wanted WHERE not_before <= ? AND leased_until <= ?
       ORDER BY (origin = 'ondemand') DESC, created_at, video_id LIMIT ?`,
      now,
      now,
      limit,
    )
    .toArray();
  for (const { video_id, attempts } of due) {
    sql.exec(
      "UPDATE wanted SET leased_until = ?, attempts = ?, not_before = ? WHERE video_id = ?",
      now + leaseSec,
      attempts + 1,
      now + Math.max(leaseSec, leaseBackoff(attempts + 1)),
      video_id,
    );
  }
  return due.map((r) => r.video_id);
}

/** Gives a leased video back: due at once, and the lease does not count as an attempt. */
function releaseWanted(sql: SqlStorage, videoId: string, now: number): void {
  sql.exec(
    `UPDATE wanted SET leased_until = 0, not_before = ?, attempts = MAX(attempts - 1, 0)
     WHERE video_id = ?`,
    now,
    videoId,
  );
}
