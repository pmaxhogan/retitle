import type { CaptionTrack, FetchFn, PlayerResult, TranscriptSegment } from "../src/types.ts";
import { fetchPlayer, fetchTranscript, pickTrack } from "../src/youtube/index.ts";

export interface Config {
  /** Origin of the retitle server, no trailing slash. */
  url: string;
  token: string;
  intervalSeconds: number;
  batch: number;
  idleSeconds: number;
  /** DEBUG=1: video ids may appear in the log. */
  debug: boolean;
  /** IP_FAMILIES=both: YouTube requests alternate between IPv4 and IPv6. */
  bothFamilies: boolean;
}

export type Family = 4 | 6;

export interface Deps {
  fetchFn: FetchFn;
  /**
   * One fetch per address family, each of which only ever connects over that family. Used for
   * YouTube requests when IP_FAMILIES=both; everything else goes through fetchFn.
   */
  familyFetch?: Record<Family, FetchFn>;
  /** Resolves after ms. Tests pass a fake that records the delay. */
  sleep: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch. */
  now: () => number;
  log: (line: Record<string, unknown>) => void;
  /** Polled between videos and after each sleep; true ends the loop. */
  shouldStop?: () => boolean;
}

export type Failure =
  | { kind: "unauthorized" }
  | { kind: "retry"; seconds: number }
  | { kind: "error"; message: string };

export type LeaseResult = { kind: "ok"; videos: string[]; retryAfter: number } | Failure;
export type SupplyStatus = "ok" | "none" | "need" | "pending";
export type SupplyResult =
  { kind: "ok"; status: SupplyStatus } | { kind: "too_large" } | { kind: "rejected" } | Failure;

export type SupplyBody = { videoId: string; supply: Record<string, unknown> };

export type Outcome =
  | "supplied"
  | "unavailable"
  | "no_captions"
  /** A Short: reported without reading its captions, which the server would not use. */
  | "short"
  | "bot_check"
  | "error"
  | "unauthorized"
  | "retry"
  | "rejected"
  | "skipped";

export interface ProcessResult {
  outcome: Outcome;
  /** YouTube gave a real answer (not a bot check, not a network error): resets the backoff. */
  playerOk: boolean;
  /** Set when outcome is "retry": the server asked us to wait this long. */
  retrySeconds?: number;
}

export const MAX_SEGMENTS = 12_000;
export const BOT_BACKOFF_START_SECONDS = 30 * 60;
export const BOT_BACKOFF_MAX_SECONDS = 6 * 60 * 60;
export const AUTH_SLEEP_SECONDS = 10 * 60;
/** This many failed reads in a row on one address family and it is rested. */
export const FAMILY_ERROR_LIMIT = 3;
export const FAMILY_REST_SECONDS = 30 * 60;
/** Stop working a batch this long after leasing it (the reservation lasts 10 minutes). */
export const LEASE_BUDGET_SECONDS = 9 * 60;
const MAX_TEXT_UNITS = 500;
const DEFAULT_RETRY_SECONDS = 300;
const MAX_IDLE_SECONDS = 60 * 60;
const SERVER_TIMEOUT_MS = 30_000;
const FAMILY_CHECK_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------- config

function intSetting(
  env: Record<string, string | undefined>,
  name: string,
  def: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

export function readConfig(env: Record<string, string | undefined>): Config {
  const rawUrl = env.RETITLE_URL?.trim();
  if (!rawUrl) throw new Error("RETITLE_URL is required (for example https://retitle.example.com)");
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`RETITLE_URL is not a valid URL: "${rawUrl}"`);
  }
  if (u.protocol !== "https:") throw new Error("RETITLE_URL must start with https://");
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash || u.username) {
    throw new Error("RETITLE_URL must be an origin only, with no path, query or credentials");
  }
  const token = env.RETITLE_TOKEN?.trim();
  if (!token) throw new Error("RETITLE_TOKEN is required");
  const intervalSeconds = intSetting(env, "INTERVAL_SECONDS", 60, 20, 86_400);
  const families = (env.IP_FAMILIES ?? "").trim().toLowerCase();
  if (families !== "" && families !== "system" && families !== "both") {
    throw new Error(`IP_FAMILIES must be "system" or "both", got "${env.IP_FAMILIES}"`);
  }
  const bothFamilies = families === "both";
  // With both families in use the pause between videos is half the interval.
  const shortestPause = bothFamilies ? intervalSeconds / 2 : intervalSeconds;
  // The server reserves leased videos for 10 minutes: never lease more than fit in 9.
  const batch = Math.min(
    intSetting(env, "BATCH", 5, 1, 20),
    Math.max(1, Math.floor(LEASE_BUDGET_SECONDS / shortestPause)),
  );
  return {
    url: u.origin,
    token,
    intervalSeconds,
    batch,
    idleSeconds: intSetting(env, "IDLE_SECONDS", 60, 1, 86_400),
    debug: env.DEBUG === "1",
    bothFamilies,
  };
}

// ---------------------------------------------------------------- server calls

function retryAfterSeconds(res: Response): number {
  const raw = res.headers.get("retry-after");
  const n = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RETRY_SECONDS;
  return Math.min(Math.ceil(n), 24 * 60 * 60);
}

/** Map a non-success status shared by both endpoints. Null when the status is not one of them. */
function mapCommonFailure(res: Response): Failure | null {
  if (res.status === 401 || res.status === 403) return { kind: "unauthorized" };
  if (res.status === 429 || res.status === 503) {
    return { kind: "retry", seconds: retryAfterSeconds(res) };
  }
  return null;
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function leaseWanted(cfg: Config, deps: Deps): Promise<LeaseResult> {
  let res: Response;
  try {
    res = await deps.fetchFn(`${cfg.url}/v1/wanted?limit=${cfg.batch}`, {
      headers: { authorization: `Bearer ${cfg.token}`, accept: "application/json" },
      signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
    });
  } catch (e) {
    return { kind: "error", message: errMessage(e) };
  }
  const failure = mapCommonFailure(res);
  if (failure) return failure;
  if (res.status !== 200) return { kind: "error", message: `HTTP ${res.status}` };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: "error", message: "unparseable body" };
  }
  const obj = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (!Array.isArray(obj.videos)) return { kind: "error", message: "no videos array" };
  const videos = obj.videos.filter((v): v is string => typeof v === "string").slice(0, cfg.batch);
  const retryAfter = typeof obj.retryAfter === "number" ? obj.retryAfter : 0;
  return { kind: "ok", videos, retryAfter };
}

export async function supply(cfg: Config, deps: Deps, body: SupplyBody): Promise<SupplyResult> {
  let res: Response;
  try {
    res = await deps.fetchFn(`${cfg.url}/v1/titles`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
    });
  } catch (e) {
    return { kind: "error", message: errMessage(e) };
  }
  const failure = mapCommonFailure(res);
  if (failure) return failure;
  if (res.status === 413) return { kind: "too_large" };
  if (res.status === 400) return { kind: "rejected" };
  if (res.status !== 200 && res.status !== 202) {
    return { kind: "error", message: `HTTP ${res.status}` };
  }
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    return { kind: "error", message: "unparseable body" };
  }
  const status = (parsed as { status?: unknown } | null)?.status;
  if (status === "ok" || status === "none" || status === "need" || status === "pending") {
    return { kind: "ok", status };
  }
  return { kind: "error", message: "unknown status in answer" };
}

// ---------------------------------------------------------------- building the body

/** Cut to max UTF-16 units (the server counts .length), never splitting a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end);
}

/** Keep every k-th item so the whole list stays covered and the count is at most max. */
export function thin<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const k = Math.ceil(items.length / max);
  return items.filter((_, i) => i % k === 0);
}

/**
 * The JSON body for step 3. `player` must be an ok or unavailable result; `track` is the chosen
 * caption track (null when the video has none) and `segments` its transcript.
 */
export function buildSupply(
  videoId: string,
  player: Extract<PlayerResult, { kind: "ok" } | { kind: "unavailable" }>,
  track: CaptionTrack | null,
  segments: TranscriptSegment[],
  maxSegments: number = MAX_SEGMENTS,
): SupplyBody {
  if (player.kind === "unavailable") return { videoId, supply: { unavailable: true } };
  const info = player.info;
  const video: Record<string, unknown> = {
    title: cut(info.title, 300),
    author: cut(info.author, 300),
    channelId: info.channelId,
    lengthSeconds: info.lengthSeconds,
    viewCount: info.viewCount,
    keywords: info.keywords.slice(0, 30).map((k) => cut(k, 60)),
    shortDescription: cut(info.shortDescription, 500),
    isLive: info.isLive,
    isLiveContent: info.isLiveContent,
    isUpcoming: info.isUpcoming,
    isPrivate: info.isPrivate,
    musicVideoType: info.musicVideoType,
  };
  // Copied faithfully; absent when the response had none (the server then treats it as not public).
  if (info.isCrawlable !== null) video.isCrawlable = info.isCrawlable;
  // Left out when the shape is unknown: the server then decides by the length alone.
  if (info.isShort !== null) video.isShort = info.isShort;
  if (!track) return { videoId, supply: { video, track: null, segments: [] } };
  return {
    videoId,
    supply: {
      video,
      track: { languageCode: track.languageCode, kind: track.kind },
      segments: thin(segments, maxSegments).map((s) => [s.tMs, cut(s.text, MAX_TEXT_UNITS)]),
    },
  };
}

// ---------------------------------------------------------------- one video

function fromSupply(r: SupplyResult, ok: Outcome, playerOk: boolean): ProcessResult {
  switch (r.kind) {
    case "ok":
      return { outcome: ok, playerOk };
    case "unauthorized":
      return { outcome: "unauthorized", playerOk };
    case "retry":
      return { outcome: "retry", playerOk, retrySeconds: r.seconds };
    case "rejected":
    case "too_large":
      return { outcome: "rejected", playerOk };
    default:
      return { outcome: "error", playerOk };
  }
}

async function supplyBody(
  cfg: Config,
  deps: Deps,
  body: SupplyBody,
  ok: Outcome,
): Promise<ProcessResult> {
  // A 413 (too_large) is dropped: the segment cap keeps bodies well under the limit.
  const r = await supply(cfg, deps, body);
  if (r.kind === "rejected" || r.kind === "too_large") {
    const line: Record<string, unknown> = { evt: "supply_rejected", reason: r.kind };
    if (cfg.debug) line.videoId = body.videoId;
    deps.log(line);
  }
  return fromSupply(r, ok, true);
}

/** The player says the video is gone or private; any other refusal says nothing about it. */
export function isGoneOrPrivate(status: string, reason: string): boolean {
  return status === "ERROR" || /private/i.test(reason);
}

/** `ytFetch` carries the two YouTube requests; the answer to the server uses deps.fetchFn. */
export async function processVideo(
  cfg: Config,
  deps: Deps,
  videoId: string,
  ytFetch: FetchFn = deps.fetchFn,
): Promise<ProcessResult> {
  const player = await fetchPlayer(videoId, ytFetch);
  if (player.kind === "bot_check") return { outcome: "bot_check", playerOk: false };
  if (player.kind === "error") {
    if (cfg.debug) deps.log({ evt: "player_error", videoId, message: player.message });
    // Messages look like "IOS: HTTP 429": a rate limit is handled like a bot check.
    if (/HTTP 429\b/.test(player.message)) return { outcome: "bot_check", playerOk: false };
    return { outcome: "error", playerOk: false };
  }
  if (player.kind === "unavailable") {
    // Age, region, members-only, outdated client and rate limits are not facts about the video.
    if (!isGoneOrPrivate(player.status, player.reason))
      return { outcome: "skipped", playerOk: true };
    return supplyBody(cfg, deps, buildSupply(videoId, player, null, []), "unavailable");
  }
  // isCrawlable is required by the server: without a boolean, do not supply.
  if (typeof player.info.isCrawlable !== "boolean") return { outcome: "skipped", playerOk: true };
  // A Short never gets a title: say so and spare YouTube the caption request.
  if (player.info.isShort === true) {
    return supplyBody(cfg, deps, buildSupply(videoId, player, null, []), "short");
  }
  const track = pickTrack(player.info.captionTracks);
  if (!track) {
    return supplyBody(cfg, deps, buildSupply(videoId, player, null, []), "no_captions");
  }
  const transcript = await fetchTranscript(track, ytFetch);
  if (transcript.kind === "error") {
    if (cfg.debug) deps.log({ evt: "transcript_error", videoId, message: transcript.message });
    // A 429 from the caption host is a request to slow down: treat it like a bot check.
    if (/\b429\b/.test(transcript.message)) return { outcome: "bot_check", playerOk: false };
    return { outcome: "error", playerOk: true };
  }
  // An empty track is a video with captions but no usable text: report it as having none.
  const segments = transcript.kind === "ok" ? transcript.segments : [];
  const usable = transcript.kind === "ok";
  return supplyBody(
    cfg,
    deps,
    buildSupply(videoId, player, usable ? track : null, segments),
    usable ? "supplied" : "no_captions",
  );
}

// ---------------------------------------------------------------- address families

interface Families {
  /** Checks each family that is not in use and whose rest is over. */
  refresh(): Promise<void>;
  /** The family for the next video and its fetch, or null to let the system pick. */
  next(): { family: Family; fetchFn: FetchFn } | null;
  /** Seconds to pause after a video. */
  pauseSeconds(): number;
  report(family: Family, r: ProcessResult): void;
}

/** True when the server's health page answers through this fetch: the family has a way out. */
async function familyWorks(cfg: Config, fetchFn: FetchFn): Promise<boolean> {
  try {
    const res = await fetchFn(`${cfg.url}/healthz`, {
      signal: AbortSignal.timeout(FAMILY_CHECK_TIMEOUT_MS),
    });
    await res.text();
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * IP_FAMILIES=both: videos alternate between IPv4 and IPv6, so each family still sees one
 * video per interval while the fetcher reads two. This spreads the reading over the two kinds
 * of address the connection already has; it is not a way past a bot check. A bot check on
 * either family stops all reading for the usual backoff, and reading then resumes on the
 * family that was checked, never on the other one instead.
 */
function makeFamilies(cfg: Config, deps: Deps): Families | null {
  const fetchers = deps.familyFetch;
  if (!cfg.bothFamilies || fetchers === undefined) return null;
  const all: Family[] = [4, 6];
  const restUntil: Record<Family, number> = { 4: 0, 6: 0 };
  const errors: Record<Family, number> = { 4: 0, 6: 0 };
  let active: Family[] = [];
  let last: Family | null = null;
  let checked: Family | null = null;
  let announced = "";

  const rest = (family: Family, why: "unreachable" | "errors"): void => {
    active = active.filter((f) => f !== family);
    restUntil[family] = deps.now() + FAMILY_REST_SECONDS * 1000;
    errors[family] = 0;
    // A family with no way out cannot be waited for.
    if (checked === family) checked = null;
    deps.log({ evt: "family_rest", family, why, minutes: FAMILY_REST_SECONDS / 60 });
  };

  return {
    async refresh() {
      for (const family of all) {
        if (active.includes(family) || deps.now() < restUntil[family]) continue;
        if (await familyWorks(cfg, fetchers[family])) active = [...active, family].sort();
        else rest(family, "unreachable");
      }
      if (active.join() !== announced) {
        announced = active.join();
        deps.log({ evt: "families", active });
      }
    },
    next() {
      if (active.length === 0) return null;
      const family =
        checked !== null && active.includes(checked)
          ? checked
          : (active.find((f) => f !== last) ?? active[0]!);
      last = family;
      return { family, fetchFn: fetchers[family] };
    },
    pauseSeconds: () => cfg.intervalSeconds / Math.max(1, active.length),
    report(family, r) {
      if (r.outcome === "bot_check") {
        checked = family;
      } else if (r.playerOk) {
        errors[family] = 0;
        if (checked === family) checked = null;
      } else if (r.outcome === "error" && ++errors[family] >= FAMILY_ERROR_LIMIT) {
        rest(family, "errors");
      }
    },
  };
}

// ---------------------------------------------------------------- the loop

export function botBackoffSeconds(streak: number): number {
  const exp = Math.min(Math.max(streak - 1, 0), 10);
  return Math.min(BOT_BACKOFF_START_SECONDS * 2 ** exp, BOT_BACKOFF_MAX_SECONDS);
}

export async function run(
  cfg: Config,
  deps: Deps,
  opts: { maxLoops?: number } = {},
): Promise<void> {
  const maxLoops = opts.maxLoops ?? Infinity;
  const stopped = () => deps.shouldStop?.() === true;
  const nap = async (seconds: number) => {
    try {
      await deps.sleep(Math.round(seconds * 1000));
    } catch (e) {
      deps.log({ evt: "sleep_error", message: errMessage(e) });
    }
  };
  let botStreak = 0;
  const families = makeFamilies(cfg, deps);
  deps.log({
    evt: "start",
    intervalSeconds: cfg.intervalSeconds,
    batch: cfg.batch,
    idleSeconds: cfg.idleSeconds,
    families: families === null ? "system" : "both",
  });

  for (let loop = 0; loop < maxLoops && !stopped(); loop++) {
    try {
      const t0 = deps.now();
      await families?.refresh();
      const lease = await leaseWanted(cfg, deps);
      if (lease.kind === "unauthorized") {
        deps.log({ evt: "unauthorized", where: "wanted", sleepSeconds: AUTH_SLEEP_SECONDS });
        await nap(AUTH_SLEEP_SECONDS);
        continue;
      }
      if (lease.kind === "retry") {
        deps.log({ evt: "lease_retry", sleepSeconds: lease.seconds });
        await nap(lease.seconds);
        continue;
      }
      if (lease.kind === "error") {
        deps.log({ evt: "lease_error", message: lease.message, sleepSeconds: cfg.idleSeconds });
        await nap(cfg.idleSeconds);
        continue;
      }
      if (lease.videos.length === 0) {
        const wait = Math.min(
          Math.max(cfg.idleSeconds, lease.retryAfter - deps.now() / 1000),
          MAX_IDLE_SECONDS,
        );
        deps.log({ evt: "idle", sleepSeconds: Math.round(wait) });
        await nap(wait);
        continue;
      }

      deps.log({ evt: "leased", count: lease.videos.length });
      let supplied = 0;
      const leasedAt = deps.now();
      for (const [index, id] of lease.videos.entries()) {
        if (stopped()) break;
        if (deps.now() - leasedAt >= LEASE_BUDGET_SECONDS * 1000) {
          deps.log({ evt: "lease_expired", dropped: lease.videos.length - index });
          break;
        }
        const v0 = deps.now();
        const via = families?.next() ?? null;
        const r = await processVideo(cfg, deps, id, via?.fetchFn);
        const line: Record<string, unknown> = {
          evt: "video",
          outcome: r.outcome,
          ms: deps.now() - v0,
        };
        if (via !== null) {
          line.family = via.family;
          families?.report(via.family, r);
        }
        if (cfg.debug) line.videoId = id;
        deps.log(line);
        if (r.playerOk) botStreak = 0;
        if (
          r.outcome === "supplied" ||
          r.outcome === "unavailable" ||
          r.outcome === "no_captions" ||
          r.outcome === "short"
        ) {
          supplied++;
        }

        if (r.outcome === "bot_check") {
          botStreak++;
          const s = botBackoffSeconds(botStreak);
          deps.log({ evt: "bot_check", streak: botStreak, sleepSeconds: s });
          await nap(s);
          break;
        }
        if (r.outcome === "unauthorized") {
          deps.log({ evt: "unauthorized", where: "titles", sleepSeconds: AUTH_SLEEP_SECONDS });
          await nap(AUTH_SLEEP_SECONDS);
          break;
        }
        if (r.outcome === "retry") {
          const s = r.retrySeconds ?? DEFAULT_RETRY_SECONDS;
          deps.log({ evt: "server_retry", sleepSeconds: s });
          await nap(s);
          break;
        }
        // One YouTube video per interval and address family, whatever happened to it.
        await nap(families?.pauseSeconds() ?? cfg.intervalSeconds);
      }
      deps.log({ evt: "batch_done", leased: lease.videos.length, supplied, ms: deps.now() - t0 });
    } catch (e) {
      deps.log({ evt: "loop_error", message: errMessage(e) });
      await nap(cfg.idleSeconds);
    }
  }
  deps.log({ evt: "stop" });
}
