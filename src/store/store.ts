import { estimateCapCostUsd, estimateCostUsd, estimateRunCostUsd } from "../llm/prices.ts";
import { DurableObject } from "cloudflare:workers";

import type { Env } from "../env.ts";
import type {
  BucketEntry,
  GenerateResponse,
  LlmStep,
  NoneReason,
  RunRecord,
  TitleSource,
  TokenRole,
} from "../types.ts";
import { base64Url, sha256Hex, toHex, videoKey } from "../util/hash.ts";
import { parseIntVar } from "../util/http.ts";
import { breakerDuration, errorBackoff, leaseBackoff, noneBackoff } from "./backoff.ts";
import { migrate } from "./schema.ts";
import type {
  BeginArgs,
  BeginResult,
  ChannelSource,
  CurrentAnswer,
  DayCounts,
  FinishArgs,
  FinishResult,
  ForceResult,
  GenLimits,
  LeaseArgs,
  LeaseResult,
  LookupArgs,
  LookupResult,
  PrecomputeLimits,
  QueueRow,
  RunDetail,
  Stats,
  SupplyBeginArgs,
  SupplyBeginOutcome,
  TokenInfo,
  Usage,
  VideoDetail,
  VideoList,
  VideoListArgs,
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
/** A track list is quick for a fetcher to check: the supplier is told to look again this soon. */
const CONFIRM_SOON = 120;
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
const TITLE_MAX = 300;
const TRANSCRIPT_MAX = 64_000;
const RUNS_SHOWN = 20;
/** A run record is deleted after this long; its transcript text goes sooner (TRANSCRIPT_DAYS). */
const RUNS_KEEP_DAYS = 365;
const LIST_MAX = 200;
/** Run times looked at for the console's percentiles. */
const USAGE_ROWS_MAX = 50_000;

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
 * A run row says what was read and written for a video, never who asked for it.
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
    if (dayIsSpent(sql, day, limits)) return { kind: "paused", retryAfterSec: day + DAY - now };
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
    if (dayIsSpent(sql, day, limits)) return { kind: "paused", retryAfterSec: day + DAY - now };

    for (const c of perToken) bump(sql, c.key, c.win);
    bump(sql, "g:gen:day", day);
    // A plain count per role and day: how much of the reading phones and fetchers carry.
    bump(sql, `g:sup:${auth.role}:day`, day);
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
      const origin = args.origin === "admin" ? "admin" : "ondemand";
      enqueue(sql, [videoId], origin, now + head, now, args.wantedMax ?? DEFAULT_WANTED_MAX);
      return { status: "need", retryAfter: now + needRetry(duration) };
    }

    // A supplier's "gone", "shape unknown" or "no caption track" keeps the video queued so a
    // fetcher or the server confirms it.
    const unconfirmed =
      args.unconfirmed === true &&
      outcome.kind === "none" &&
      (outcome.reason === "ineligible" ||
        (outcome.reason === "no_transcript" && outcome.detail === "no_track"));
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
      (queued.origin === "push" || queued.origin === "feed") &&
      queued.attempts < MAX_CAPTION_ATTEMPTS;
    const record = (
      kind: "ok" | "none" | "error",
      fields: { reason?: string; detail?: string; title?: string },
    ): void => {
      if (args.run === undefined) return;
      insertRun(sql, args.run, {
        videoId,
        now,
        origin: args.origin ?? queued?.origin ?? "ondemand",
        source,
        promptVersion: args.promptVersion,
        outcome: kind,
        ...fields,
      });
      pruneRuns(sql, now, parseIntVar(this.env.TRANSCRIPT_DAYS, 90));
    };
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
        record("ok", { title: outcome.title });
        return { status: "ok", title: outcome.title };
      }
      case "none": {
        if (unconfirmed) {
          record("none", { reason: outcome.reason, detail: UNCONFIRMED });
          const kept = storeNone(
            sql,
            videoId,
            key,
            now,
            attempts,
            outcome.reason,
            UNCONFIRMED,
            now + UNCONFIRMED_TTL,
            source,
          );
          // The video may well have captions the supplier could not use, and a title soon.
          return outcome.reason === "no_transcript"
            ? { status: "pending", retryAfter: now + CONFIRM_SOON }
            : kept;
        }
        const retryAfter =
          now + Math.max(outcome.retryAfterSec, noneBackoff(outcome.reason, attempts));
        record("none", { reason: outcome.reason, detail: outcome.detail });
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
        record("error", { reason: "failed", detail: outcome.message });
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
    limits: Pick<GenLimits, "ytFetchPerMin" | "dailyGenBudget" | "dailyHaikuUsdCap">,
  ): Promise<string[]> {
    const sql = this.ctx.storage.sql;
    await this.retireExhausted(now);
    if (now < kvNumber(sql, "breaker_until")) return [];
    // Half-open: the pause is over but no read has succeeded since, so probe with one video.
    const halfOpen = kvNumber(sql, "breaker_consecutive") > 0;
    const minute = windowStart(now, MINUTE);
    const day = windowStart(now, DAY);
    if (haikuCapReached(sql, day, limits.dailyHaikuUsdCap)) return [];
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
      wanted: { admin: 0, ondemand: 0, push: 0, feed: 0, leased: 0 },
      tokens: { active: 0, revoked: 0 },
      breaker: { open: false, until: 0, consecutive: 0 },
      today: dayCounts(sql, windowStart(now, DAY)),
      yesterday: dayCounts(sql, windowStart(now, DAY) - DAY),
      precompute: {
        channels: { manual: 0, api: 0 },
        hubLive: 0,
        gone: 0,
        googleTokens: 0,
        googleFailing: 0,
        googleOldestOkAt: 0,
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
      if (
        q.origin === "admin" ||
        q.origin === "ondemand" ||
        q.origin === "push" ||
        q.origin === "feed"
      ) {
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
    const google = sql
      .exec<{ failing: number; oldest: number }>(
        `SELECT COALESCE(SUM(fails > 0), 0) AS failing, COALESCE(MIN(last_ok_at), 0) AS oldest
         FROM google_tokens`,
      )
      .one();
    stats.precompute.googleFailing = google.failing;
    stats.precompute.googleOldestOkAt = google.oldest;
    stats.precompute.queuedToday = counter(sql, "g:pre:day", day);
    return stats;
  }

  /**
   * Ends the breaker's wait now, for the operator. The streak stays: the server probes with
   * one video, and a block straight after backs off for longer than the wait cut short here.
   */
  async closeBreaker(now: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (now >= kvNumber(sql, "breaker_until")) return false;
    setKv(sql, "breaker_until", String(now));
    return true;
  }

  /** Removes everything kept about one video: its answer, its place in the queue, its runs. */
  async purge(videoId: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const existed =
      getRow(sql, videoId) !== null ||
      sql.exec("SELECT 1 FROM wanted WHERE video_id = ?", videoId).toArray().length > 0 ||
      sql.exec("SELECT 1 FROM runs WHERE video_id = ? LIMIT 1", videoId).toArray().length > 0;
    sql.exec("DELETE FROM titles WHERE video_id = ?", videoId);
    sql.exec("DELETE FROM wanted WHERE video_id = ?", videoId);
    sql.exec("DELETE FROM runs WHERE video_id = ?", videoId);
    return existed;
  }

  /**
   * The operator asks for a video again, by hand. Only the stored answer and its backoff are
   * set aside: the community check, the eligibility check, the breaker and the day's budget
   * all apply to the new run as to any other. When the server may not read YouTube now, the
   * video goes to the front of the queue for a fetcher.
   */
  async force(
    videoId: string,
    now: number,
    limits: Pick<GenLimits, "ytFetchPerMin" | "dailyGenBudget" | "dailyHaikuUsdCap"> & {
      wantedMax?: number;
    },
  ): Promise<ForceResult> {
    const key = await videoKey(videoId);
    const sql = this.ctx.storage.sql;
    const row = getRow(sql, videoId);
    if (row?.status === "pending" && now - row.updated_at < PENDING_TTL)
      return { kind: "inflight" };
    const minute = windowStart(now, MINUTE);
    const day = windowStart(now, DAY);
    if (dayIsSpent(sql, day, limits)) return { kind: "paused", retryAfterSec: day + DAY - now };

    const blocked = now < kvNumber(sql, "breaker_until");
    if (blocked || counter(sql, "g:yt:min", minute) >= limits.ytFetchPerMin) {
      const max = limits.wantedMax ?? DEFAULT_WANTED_MAX;
      const queued =
        sql.exec("SELECT 1 FROM wanted WHERE video_id = ?", videoId).toArray().length > 0;
      // A queue full of asked-for videos has no room to make: say so and keep the answer.
      if (!queued && !hasRoom(sql, max)) return { kind: "full", retryAfterSec: MINUTE };
      sql.exec("DELETE FROM titles WHERE video_id = ?", videoId);
      if (queued) {
        // A fetcher that holds the video right now keeps its lease; otherwise it is due at once.
        sql.exec(
          `UPDATE wanted SET origin = 'admin', attempts = 0,
             not_before = CASE WHEN leased_until > ? THEN not_before ELSE ? END
           WHERE video_id = ?`,
          now,
          now,
          videoId,
        );
      } else {
        enqueue(sql, [videoId], "admin", now, now, max);
      }
      return { kind: "queued", why: blocked ? "breaker" : "pacing" };
    }

    sql.exec("DELETE FROM titles WHERE video_id = ?", videoId);
    sql.exec("UPDATE wanted SET origin = 'admin' WHERE video_id = ?", videoId);
    bump(sql, "g:yt:min", minute);
    bump(sql, "g:gen:day", day);
    pruneCounters(sql, now);
    claim(sql, videoId, key, now);
    return { kind: "go" };
  }

  /** Stored answers, newest first, each with its latest run. */
  async listVideos(args: VideoListArgs): Promise<VideoList> {
    const sql = this.ctx.storage.sql;
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (args.status === "ok" || args.status === "none" || args.status === "pending") {
      where.push("t.status = ?");
      params.push(args.status);
    }
    if (typeof args.reason === "string" && args.reason !== "") {
      where.push("t.reason = ?");
      params.push(args.reason);
    }
    if (args.source === "server" || args.source === "supplied") {
      where.push("t.source = ?");
      params.push(args.source);
    }
    const q = (args.q ?? "").trim().slice(0, 100);
    if (q !== "") {
      const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
      where.push(
        `(t.video_id = ? OR t.title LIKE ? ESCAPE '\\' OR r.original_title LIKE ? ESCAPE '\\'
          OR r.channel LIKE ? ESCAPE '\\')`,
      );
      params.push(q, like, like, like);
    }
    const from = `FROM titles t LEFT JOIN runs r
      ON r.id = (SELECT MAX(id) FROM runs WHERE video_id = t.video_id)`;
    const clause = (parts: string[]): string =>
      parts.length > 0 ? `WHERE ${parts.join(" AND ")}` : "";
    const total = sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n ${from} ${clause(where)}`, ...params)
      .one().n;

    const cursor = /^(\d{1,12})\.([A-Za-z0-9_-]{11})$/.exec(args.before ?? "");
    if (cursor !== null) {
      const at = Number(cursor[1]);
      where.push("(t.updated_at < ? OR (t.updated_at = ? AND t.video_id < ?))");
      params.push(at, at, cursor[2] ?? "");
    }
    const limit = Math.min(Math.max(Math.floor(args.limit) || 50, 1), LIST_MAX);
    const rows = sql
      .exec<ListRow>(
        `SELECT t.video_id, t.status, t.title, t.reason, t.detail, t.language, t.provider, t.model,
           t.track, t.source, t.attempts, t.retry_after, t.created_at, t.updated_at,
           r.id AS run_id, r.at AS run_at, r.origin AS run_origin, r.original_title, r.channel,
           r.length_s, r.input_tokens, r.output_tokens, r.ms_total, r.ms_llm, r.llm_attempts,
           r.transcript_chars, r.sampled, r.steps AS run_steps, r.model AS run_model
         ${from} ${clause(where)} ORDER BY t.updated_at DESC, t.video_id DESC LIMIT ?`,
        ...params,
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      videos: page.map((row) => ({
        videoId: row.video_id,
        ...currentAnswer(row),
        run:
          row.run_id === null
            ? null
            : {
                id: row.run_id,
                at: row.run_at ?? 0,
                origin: row.run_origin ?? "ondemand",
                originalTitle: row.original_title,
                channel: row.channel,
                lengthSeconds: row.length_s,
                inputTokens: row.input_tokens,
                outputTokens: row.output_tokens,
                costUsd: estimateRunCostUsd({
                  steps: parseSteps(row.run_steps),
                  model: row.run_model,
                  inputTokens: row.input_tokens,
                  outputTokens: row.output_tokens,
                }),
                msTotal: row.ms_total,
                msLlm: row.ms_llm,
                llmAttempts: row.llm_attempts,
                transcriptChars: row.transcript_chars,
                sampled: row.sampled === null ? null : row.sampled === 1,
              },
      })),
      total,
      next:
        rows.length > limit && last !== undefined ? `${last.updated_at}.${last.video_id}` : null,
    };
  }

  /** One video: its stored answer, its place in the queue and its latest runs. */
  async getVideo(videoId: string): Promise<VideoDetail | null> {
    const sql = this.ctx.storage.sql;
    const row = getRow(sql, videoId);
    const queue = sql
      .exec<WantedRow>(
        `SELECT video_id, origin, not_before, leased_until, attempts, created_at
         FROM wanted WHERE video_id = ?`,
        videoId,
      )
      .toArray()[0];
    const runs = sql
      .exec<RunRow>(
        "SELECT * FROM runs WHERE video_id = ? ORDER BY id DESC LIMIT ?",
        videoId,
        RUNS_SHOWN,
      )
      .toArray();
    if (row === null && queue === undefined && runs.length === 0) return null;
    return {
      videoId,
      current: row === null ? null : currentAnswer(row),
      queue:
        queue === undefined
          ? null
          : {
              origin: queue.origin,
              notBefore: queue.not_before,
              leasedUntil: queue.leased_until,
              attempts: queue.attempts,
              createdAt: queue.created_at,
            },
      runs: runs.map(runDetail),
    };
  }

  /** The wanted queue in the order a fetcher is given it. */
  async listQueue(limit: number): Promise<{ queue: QueueRow[]; total: number }> {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<WantedRow>(
        `SELECT video_id, origin, not_before, leased_until, attempts, created_at FROM wanted
         ORDER BY ${QUEUE_ORDER} LIMIT ?`,
        Math.min(Math.max(Math.floor(limit) || LIST_MAX, 1), LIST_MAX),
      )
      .toArray();
    return {
      queue: rows.map((r) => ({
        videoId: r.video_id,
        origin: r.origin,
        notBefore: r.not_before,
        leasedUntil: r.leased_until,
        attempts: r.attempts,
        createdAt: r.created_at,
      })),
      total: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM wanted").one().n,
    };
  }

  /** Runs, tokens and timings by UTC day and by model, from the run table. */
  async usage(now: number, days: number): Promise<Usage> {
    const sql = this.ctx.storage.sql;
    const span = Math.min(Math.max(Math.floor(days) || 14, 1), 90);
    const since = windowStart(now, DAY) - (span - 1) * DAY;
    const dayRows = sql
      .exec<{
        day: number;
        runs: number;
        ok: number;
        nones: number;
        errors: number;
        supplied: number;
        input_tokens: number;
        output_tokens: number;
      }>(
        `SELECT at - at % 86400 AS day, COUNT(*) AS runs,
           COALESCE(SUM(outcome = 'ok'), 0) AS ok, COALESCE(SUM(outcome = 'none'), 0) AS nones,
           COALESCE(SUM(outcome = 'error'), 0) AS errors,
           COALESCE(SUM(source = 'supplied'), 0) AS supplied,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens
         FROM runs WHERE at >= ? GROUP BY day ORDER BY day DESC`,
        since,
      )
      .toArray();
    // A run that fell back to a second model spent tokens on both, so each call is credited to
    // the model that made it. A run recorded without its calls counts as one call of its model.
    // CASE, not AND: only CASE promises that the length is not asked of text that is not JSON.
    const modelRows = modelCalls(sql, since, Number.MAX_SAFE_INTEGER);
    const timed = sql
      .exec<{
        day: number;
        ms_total: number | null;
        ms_llm: number | null;
        provider: string | null;
        model: string | null;
      }>(
        `SELECT at - at % 86400 AS day, ms_total, ms_llm, provider, model FROM runs
         WHERE at >= ? AND outcome = 'ok' ORDER BY id DESC LIMIT ?`,
        since,
        USAGE_ROWS_MAX,
      )
      .toArray();
    const total = new Map<number, number[]>();
    const llmByDay = new Map<number, number[]>();
    const llmByModel = new Map<string, number[]>();
    const push = <K>(map: Map<K, number[]>, key: K, value: number | null): void => {
      if (value === null) return;
      const list = map.get(key);
      if (list === undefined) map.set(key, [value]);
      else list.push(value);
    };
    for (const t of timed) {
      push(total, t.day, t.ms_total);
      push(llmByDay, t.day, t.ms_llm);
      push(llmByModel, `${t.provider ?? ""}|${t.model ?? ""}`, t.ms_llm);
    }
    return {
      days: dayRows.map((d) => ({
        day: d.day,
        runs: d.runs,
        ok: d.ok,
        none: d.nones,
        errors: d.errors,
        supplied: d.supplied,
        inputTokens: d.input_tokens,
        outputTokens: d.output_tokens,
        msP50: percentile(total.get(d.day), 0.5),
        msP90: percentile(total.get(d.day), 0.9),
        llmMsP50: percentile(llmByDay.get(d.day), 0.5),
      })),
      models: modelRows.map((m) => ({
        provider: m.provider,
        model: m.model,
        runs: m.runs,
        calls: m.calls,
        ok: m.ok,
        inputTokens: m.input_tokens,
        outputTokens: m.output_tokens,
        costUsd: estimateCostUsd(m.model, m.input_tokens, m.output_tokens),
        llmMsP50: percentile(llmByModel.get(`${m.provider}|${m.model}`), 0.5),
      })),
    };
  }
}

// ---------------------------------------------------------------- helpers

function windowStart(now: number, span: number): number {
  return now - (now % span);
}

/**
 * Model calls of the runs recorded in [since, until), grouped by provider and model. A run
 * that fell back to a second model spent tokens on both, so each call is credited to the
 * model that made it. A run recorded without its calls counts as one call of its model.
 * The admin usage table and the daily Anthropic cap both read this, so they cannot disagree.
 */
function modelCalls(sql: SqlStorage, since: number, until: number): ModelCallRow[] {
  // CASE, not AND: only CASE promises that the length is not asked of text that is not JSON.
  const hasSteps = "(CASE WHEN json_valid(steps) THEN json_array_length(steps) > 0 ELSE 0 END)";
  return sql
    .exec<ModelCallRow>(
      `WITH calls AS (
         SELECT r.id AS run_id, json_extract(s.value, '$.provider') AS provider,
           json_extract(s.value, '$.model') AS model,
           COALESCE(json_extract(s.value, '$.result') = 'ok', 0) AS wrote,
           COALESCE(json_extract(s.value, '$.inputTokens'), 0) AS input_tokens,
           COALESCE(json_extract(s.value, '$.outputTokens'), 0) AS output_tokens
         FROM runs r, json_each(CASE WHEN ${hasSteps} THEN r.steps ELSE '[]' END) s
         WHERE r.at >= ? AND r.at < ?
         UNION ALL
         SELECT id, provider, model, outcome = 'ok', COALESCE(input_tokens, 0),
           COALESCE(output_tokens, 0)
         FROM runs WHERE at >= ? AND at < ? AND NOT ${hasSteps}
       )
       SELECT provider, model, COUNT(DISTINCT run_id) AS runs, COUNT(*) AS calls,
         COALESCE(SUM(wrote), 0) AS ok, COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens
       FROM calls WHERE provider IS NOT NULL AND model IS NOT NULL
       GROUP BY provider, model ORDER BY runs DESC, provider, model`,
      since,
      until,
      since,
      until,
    )
    .toArray();
}

type ModelCallRow = {
  provider: string;
  model: string;
  runs: number;
  calls: number;
  ok: number;
  input_tokens: number;
  output_tokens: number;
};

/**
 * Estimated dollars of Anthropic calls in one UTC day (see `estimateCapCostUsd`), counted
 * from the run history every call is recorded in, the table the admin usage view reads.
 * That keeps the cap and the admin page in step and covers spend from before the cap
 * existed. The cost is one indexed range over the day's runs (`runs_at`), done only once a
 * request has passed the cheaper checks and is about to start a model call, so at most as
 * often as the day's generation budget allows; no running total is kept to drift or seed.
 */
function haikuSpentUsd(sql: SqlStorage, day: number): number {
  let total = 0;
  for (const m of modelCalls(sql, day, day + DAY)) {
    total += estimateCapCostUsd(m.provider, m.model, m.input_tokens, m.output_tokens);
  }
  return total;
}

/**
 * The cap holds when the day's estimate has reached it. Runs are recorded when they finish,
 * so a run already in flight is not in the total: it may finish, and a day can end one run
 * (a few thousandths of a dollar) over the cap. That is accepted.
 */
function haikuCapReached(sql: SqlStorage, day: number, cap: number): boolean {
  return haikuSpentUsd(sql, day) >= cap;
}

/** No generation starts once the day's count budget or its Anthropic dollar cap is used up. */
function dayIsSpent(
  sql: SqlStorage,
  day: number,
  limits: Pick<GenLimits, "dailyGenBudget" | "dailyHaikuUsdCap">,
): boolean {
  return (
    counter(sql, "g:gen:day", day) >= limits.dailyGenBudget ||
    haikuCapReached(sql, day, limits.dailyHaikuUsdCap)
  );
}

function dayCounts(sql: SqlStorage, day: number): DayCounts {
  return {
    generations: counter(sql, "g:gen:day", day),
    haikuUsd: haikuSpentUsd(sql, day),
    reads: counter(sql, "g:read:day", day),
    supplied: {
      supplier: counter(sql, "g:sup:supplier:day", day),
      fetcher: counter(sql, "g:sup:fetcher:day", day),
    },
  };
}

function percentile(values: number[] | undefined, p: number): number | null {
  if (values === undefined || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  // Nearest rank: the 90th percentile of ten values is the ninth, not the largest.
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null;
}

type ListRow = TitleRow & {
  run_id: number | null;
  run_at: number | null;
  run_origin: string | null;
  original_title: string | null;
  channel: string | null;
  length_s: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  ms_total: number | null;
  ms_llm: number | null;
  llm_attempts: number | null;
  transcript_chars: number | null;
  sampled: number | null;
  run_steps: string | null;
  run_model: string | null;
};

type WantedRow = {
  video_id: string;
  origin: string;
  not_before: number;
  leased_until: number;
  attempts: number;
  created_at: number;
};

type RunRow = {
  id: number;
  video_id: string;
  at: number;
  origin: string;
  source: string;
  outcome: string;
  reason: string | null;
  detail: string | null;
  title: string | null;
  community: string | null;
  original_title: string | null;
  channel: string | null;
  channel_id: string | null;
  length_s: number | null;
  views: number | null;
  language: string | null;
  track: string | null;
  transcript: string | null;
  transcript_chars: number | null;
  speech_chars: number | null;
  sampled: number | null;
  provider: string | null;
  model: string | null;
  prompt_version: number | null;
  llm_attempts: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  ms_total: number | null;
  ms_read: number | null;
  ms_llm: number | null;
  steps: string | null;
};

function currentAnswer(
  row: Pick<
    TitleRow,
    | "status"
    | "title"
    | "reason"
    | "detail"
    | "language"
    | "provider"
    | "model"
    | "track"
    | "source"
    | "attempts"
    | "retry_after"
    | "created_at"
    | "updated_at"
  >,
): CurrentAnswer {
  return {
    status: row.status === "ok" || row.status === "none" ? row.status : "pending",
    title: row.title,
    reason: row.reason,
    detail: row.detail,
    language: row.language,
    provider: row.provider,
    model: row.model,
    track: row.track,
    source: row.source,
    attempts: row.attempts,
    retryAfter: row.retry_after,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseSteps(raw: string | null): LlmStep[] {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? (value as LlmStep[]) : [];
  } catch {
    return [];
  }
}

function runDetail(row: RunRow): RunDetail {
  return {
    id: row.id,
    at: row.at,
    origin: row.origin,
    source: row.source,
    outcome: row.outcome === "ok" || row.outcome === "none" ? row.outcome : "error",
    reason: row.reason,
    detail: row.detail,
    title: row.title,
    community: row.community,
    promptVersion: row.prompt_version,
    video:
      row.original_title === null
        ? null
        : {
            title: row.original_title,
            channel: row.channel ?? "",
            channelId: row.channel_id ?? "",
            lengthSeconds: row.length_s ?? 0,
            viewCount: row.views,
          },
    transcript:
      row.transcript_chars === null
        ? null
        : {
            text: row.transcript,
            chars: row.transcript_chars,
            speechChars: row.speech_chars ?? 0,
            sampled: row.sampled === 1,
            language: row.language ?? "",
            track: row.track ?? "",
          },
    llm:
      row.llm_attempts === null && row.provider === null
        ? null
        : {
            provider: row.provider,
            model: row.model,
            attempts: row.llm_attempts,
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
            costUsd: estimateRunCostUsd({
              steps: parseSteps(row.steps),
              model: row.model,
              inputTokens: row.input_tokens,
              outputTokens: row.output_tokens,
            }),
            steps: parseSteps(row.steps),
          },
    ms: { total: row.ms_total, read: row.ms_read, llm: row.ms_llm },
  };
}

/**
 * Keeps what one run learned. Nothing about a video that is not known to be public is kept:
 * the pipeline only sends details once the eligibility check passed, and this drops them
 * again for the two verdicts reached before that check.
 */
function insertRun(
  sql: SqlStorage,
  run: RunRecord,
  meta: {
    videoId: string;
    now: number;
    origin: string;
    source: TitleSource;
    promptVersion: number;
    outcome: "ok" | "none" | "error";
    reason?: string;
    detail?: string;
    title?: string;
  },
): void {
  const keep = !(
    meta.outcome === "none" &&
    (meta.reason === "ineligible" || meta.reason === "community")
  );
  const video = keep ? run.video : undefined;
  const transcript = keep ? run.transcript : undefined;
  const llm = run.llm;
  sql.exec(
    `INSERT INTO runs (video_id, at, origin, source, outcome, reason, detail, title, community,
       original_title, channel, channel_id, length_s, views, language, track, transcript,
       transcript_chars, speech_chars, sampled, provider, model, prompt_version, llm_attempts,
       input_tokens, output_tokens, ms_total, ms_read, ms_llm, steps)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    meta.videoId,
    meta.now,
    meta.origin,
    meta.source,
    meta.outcome,
    meta.reason ?? null,
    meta.detail === undefined ? null : meta.detail.slice(0, DETAIL_MAX),
    meta.title ?? null,
    run.community,
    video === undefined ? null : video.title.slice(0, TITLE_MAX),
    video === undefined ? null : video.channel.slice(0, TITLE_MAX),
    video === undefined ? null : video.channelId.slice(0, 64),
    video === undefined ? null : video.lengthSeconds,
    video?.viewCount ?? null,
    transcript?.language ?? null,
    transcript?.track ?? null,
    transcript === undefined ? null : transcript.text.slice(0, TRANSCRIPT_MAX),
    transcript === undefined ? null : transcript.text.length,
    transcript?.speechChars ?? null,
    transcript === undefined ? null : transcript.sampled ? 1 : 0,
    llm?.provider ?? null,
    llm?.model ?? null,
    meta.promptVersion,
    llm?.attempts ?? null,
    llm?.inputTokens ?? null,
    llm?.outputTokens ?? null,
    Math.round(run.msTotal),
    Math.round(run.msRead),
    run.msLlm === undefined ? null : Math.round(run.msLlm),
    llm?.steps === undefined ? null : JSON.stringify(llm.steps),
  );
}

/** Drops transcript text past its keep time, at most once an hour. The rest of the run stays. */
function pruneRuns(sql: SqlStorage, now: number, transcriptDays: number): void {
  if (now - kvNumber(sql, "runs_pruned_at") < HOUR) return;
  sql.exec(
    "UPDATE runs SET transcript = NULL WHERE transcript IS NOT NULL AND at < ?",
    now - Math.max(transcriptDays, 0) * DAY,
  );
  sql.exec("DELETE FROM runs WHERE at < ?", now - RUNS_KEEP_DAYS * DAY);
  setKv(sql, "runs_pruned_at", String(now));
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
 * answer. When the queue is full an on-demand or operator-asked video makes room by evicting
 * the oldest push or feed one; push and feed videos are dropped instead.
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
      if (origin !== "ondemand" && origin !== "admin") continue;
      const victim = sql
        .exec<{ video_id: string }>(
          `SELECT video_id FROM wanted WHERE origin IN ('push', 'feed')
           ORDER BY created_at, video_id LIMIT 1`,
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

/** Whether an asked-for video fits: a free place, or a look-ahead row that can make way. */
function hasRoom(sql: SqlStorage, max: number): boolean {
  if (sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM wanted").one().n < max) return true;
  return (
    sql.exec("SELECT 1 FROM wanted WHERE origin IN ('push', 'feed') LIMIT 1").toArray().length > 0
  );
}

/** Operator-asked videos first, then on-demand ones, then the rest; oldest first in each. */
const QUEUE_ORDER = "(origin = 'admin') DESC, (origin = 'ondemand') DESC, created_at, video_id";

/**
 * Leases up to `limit` due videos in queue order. A lease that ends
 * without an answer leaves the video due again only after 10 min x 2^(attempts - 1), so a
 * client that keeps no memory of what it refused cannot be asked for the same video in a loop.
 */
function leaseDue(sql: SqlStorage, now: number, limit: number, leaseSec: number): string[] {
  const due = sql
    .exec<{ video_id: string; attempts: number }>(
      `SELECT video_id, attempts FROM wanted WHERE not_before <= ? AND leased_until <= ?
       ORDER BY ${QUEUE_ORDER} LIMIT ?`,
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
