import { DurableObject } from "cloudflare:workers";

import type { Env } from "../env.ts";
import type { BucketEntry, GenerateResponse, NoneReason } from "../types.ts";
import { base64Url, sha256Hex, toHex, videoKey } from "../util/hash.ts";
import { breakerDuration, errorBackoff, noneBackoff } from "./backoff.ts";
import type {
  BeginArgs,
  BeginResult,
  FinishArgs,
  FinishResult,
  LookupArgs,
  LookupResult,
  Stats,
  TokenInfo,
} from "./types.ts";

const MINUTE = 60;
const DAY = 86400;
/** A pending row older than this belongs to a generation that died; anyone may take over. */
const PENDING_TTL = 60;
const INFLIGHT_RETRY = 10;
const DETAIL_MAX = 200;
const LABEL_MAX = 80;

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
  created_at: number;
  updated_at: number;
};

type Auth = { ok: true; tokenId: string | null } | { ok: false };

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
    sql.exec(`CREATE TABLE IF NOT EXISTS titles (
      video_id TEXT PRIMARY KEY, key TEXT NOT NULL, prefix TEXT NOT NULL, status TEXT NOT NULL,
      title TEXT, reason TEXT, detail TEXT, language TEXT, provider TEXT, model TEXT, track TEXT,
      prompt_version INTEGER, attempts INTEGER NOT NULL DEFAULT 0, retry_after INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    sql.exec("CREATE INDEX IF NOT EXISTS titles_prefix ON titles (prefix)");
    sql.exec(`CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
      created_at INTEGER NOT NULL, revoked_at INTEGER)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS counters (
      key TEXT NOT NULL, win INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (key, win))`);
    sql.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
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

    const until = kvNumber(sql, "breaker_until");
    if (now < until) return { kind: "paused", retryAfterSec: until - now };
    if (counter(sql, "g:yt:min", minute) >= limits.ytFetchPerMin) {
      return { kind: "paused", retryAfterSec: minute + MINUTE - now };
    }
    if (counter(sql, "g:gen:day", day) >= limits.dailyGenBudget) {
      return { kind: "paused", retryAfterSec: day + DAY - now };
    }

    for (const c of callerLimits) bump(sql, c.key, c.win);
    bump(sql, "g:yt:min", minute);
    bump(sql, "g:gen:day", day);
    pruneCounters(sql, now);

    sql.exec(
      `INSERT INTO titles (video_id, key, prefix, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 1, ?, ?)
       ON CONFLICT (video_id) DO UPDATE SET status = 'pending', title = NULL, reason = NULL,
         detail = NULL, retry_after = NULL, attempts = attempts + 1, updated_at = excluded.updated_at`,
      args.videoId,
      key,
      key.slice(0, 4),
      now,
      now,
    );
    return { kind: "go" };
  }

  async finish(args: FinishArgs): Promise<FinishResult> {
    const { videoId, outcome, now } = args;
    const key = await videoKey(videoId);
    const sql = this.ctx.storage.sql;
    const attempts = getRow(sql, videoId)?.attempts ?? 1;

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
        });
        setKv(sql, "breaker_consecutive", "0");
        return { kind: "response", response: { status: "ok", title: outcome.title } };
      }
      case "none": {
        const retryAfter =
          now + Math.max(outcome.retryAfterSec, noneBackoff(outcome.reason, attempts));
        return storeNone(
          sql,
          videoId,
          key,
          now,
          attempts,
          outcome.reason,
          outcome.detail,
          retryAfter,
        );
      }
      case "error": {
        const retryAfter = now + errorBackoff(attempts);
        return storeNone(sql, videoId, key, now, attempts, "failed", outcome.message, retryAfter);
      }
      case "blocked": {
        // A block says nothing about this video, so the row goes; the breaker pauses everyone.
        sql.exec("DELETE FROM titles WHERE video_id = ? AND status = 'pending'", videoId);
        const consecutive = kvNumber(sql, "breaker_consecutive") + 1;
        const duration = breakerDuration(consecutive);
        setKv(sql, "breaker_consecutive", String(consecutive));
        setKv(sql, "breaker_until", String(now + duration));
        return { kind: "paused", retryAfterSec: duration };
      }
    }
  }

  // ----------------------------------------------------------------- tokens

  async createToken(label: string, now: number): Promise<{ id: string; token: string }> {
    const sql = this.ctx.storage.sql;
    const id = `tk_${toHex(crypto.getRandomValues(new Uint8Array(6)))}`;
    const token = `rt_${base64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
    sql.exec(
      "INSERT INTO tokens (id, hash, label, created_at) VALUES (?, ?, ?, ?)",
      id,
      await sha256Hex(token),
      label.slice(0, LABEL_MAX),
      now,
    );
    return { id, token };
  }

  async listTokens(): Promise<TokenInfo[]> {
    return this.ctx.storage.sql
      .exec<{ id: string; label: string; created_at: number; revoked_at: number | null }>(
        "SELECT id, label, created_at, revoked_at FROM tokens ORDER BY created_at, id",
      )
      .toArray()
      .map((r) => ({ id: r.id, label: r.label, createdAt: r.created_at, revokedAt: r.revoked_at }));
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
      titles: { ok: 0, none: {}, pending: 0 },
      tokens: { active: 0, revoked: 0 },
      breaker: { open: false, until: 0, consecutive: 0 },
      today: { generations: 0, reads: 0 },
    };
    const groups = sql
      .exec<{ status: string; reason: string | null; n: number }>(
        "SELECT status, reason, COUNT(*) AS n FROM titles GROUP BY status, reason",
      )
      .toArray();
    for (const g of groups) {
      if (g.status === "ok") stats.titles.ok += g.n;
      else if (g.status === "pending") stats.titles.pending += g.n;
      else if (g.reason !== null) {
        const reason = g.reason as NoneReason;
        stats.titles.none[reason] = (stats.titles.none[reason] ?? 0) + g.n;
      }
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
    stats.today = {
      generations: counter(sql, "g:gen:day", day),
      reads: counter(sql, "g:read:day", day),
    };
    return stats;
  }

  async purge(videoId: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const existed = getRow(sql, videoId) !== null;
    sql.exec("DELETE FROM titles WHERE video_id = ?", videoId);
    return existed;
  }
}

// ---------------------------------------------------------------- helpers

function windowStart(now: number, span: number): number {
  return now - (now % span);
}

function authenticate(sql: SqlStorage, tokenHash: string | null, publicMode: boolean): Auth {
  if (tokenHash === null) return publicMode ? { ok: true, tokenId: null } : { ok: false };
  const row = sql
    .exec<{ id: string }>("SELECT id FROM tokens WHERE hash = ? AND revoked_at IS NULL", tokenHash)
    .toArray()[0];
  return row === undefined ? { ok: false } : { ok: true, tokenId: row.id };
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
       model, track, prompt_version, attempts, retry_after, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (video_id) DO UPDATE SET status = excluded.status, title = excluded.title,
       reason = excluded.reason, detail = excluded.detail, language = excluded.language,
       provider = excluded.provider, model = excluded.model, track = excluded.track,
       prompt_version = excluded.prompt_version, retry_after = excluded.retry_after,
       updated_at = excluded.updated_at`,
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
): FinishResult {
  save(sql, videoId, key, now, attempts, {
    status: "none",
    reason,
    detail: detail.slice(0, DETAIL_MAX),
    retry_after: retryAfter,
  });
  return { kind: "response", response: { status: "none", reason, retryAfter } };
}
