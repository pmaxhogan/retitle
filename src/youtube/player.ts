import type { CaptionTrack, FetchFn, PlayerResult, VideoInfo } from "../types.ts";
import { PLAYER_CLIENTS, PLAYER_URL, REQUEST_TIMEOUT_MS, type PlayerClient } from "./clients.ts";

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const BOT_RE = /not a bot/i;

type Json = Record<string, unknown>;

function asObject(v: unknown): Json | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function num(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function parseTracks(body: Json): CaptionTrack[] {
  const renderer = asObject(asObject(body.captions)?.playerCaptionsTracklistRenderer);
  const raw = renderer?.captionTracks;
  if (!Array.isArray(raw)) return [];
  const out: CaptionTrack[] = [];
  for (const item of raw) {
    const t = asObject(item);
    const baseUrl = str(t?.baseUrl);
    const languageCode = str(t?.languageCode);
    if (!t || !baseUrl || !languageCode) continue;
    out.push({ baseUrl, languageCode, kind: t.kind === "asr" ? "asr" : "manual" });
  }
  return out;
}

function parseInfo(body: Json, details: Json, forceUpcoming: boolean): VideoInfo {
  const keywords = Array.isArray(details.keywords)
    ? details.keywords.filter((k): k is string => typeof k === "string")
    : [];
  return {
    videoId: str(details.videoId),
    title: str(details.title),
    author: str(details.author),
    channelId: str(details.channelId),
    lengthSeconds: num(details.lengthSeconds) ?? 0,
    viewCount: num(details.viewCount),
    keywords,
    shortDescription: str(details.shortDescription),
    isLive: details.isLive === true,
    isLiveContent: details.isLiveContent === true,
    isUpcoming: forceUpcoming || details.isUpcoming === true,
    isPrivate: details.isPrivate === true,
    isCrawlable: typeof details.isCrawlable === "boolean" ? details.isCrawlable : null,
    musicVideoType: str(details.musicVideoType) || null,
    captionTracks: parseTracks(body),
  };
}

type Attempt =
  | { kind: "ok"; info: VideoInfo }
  | { kind: "bot_check" }
  | { kind: "unavailable"; status: string; reason: string }
  | { kind: "error"; message: string };

async function tryClient(
  client: PlayerClient,
  videoId: string,
  fetchFn: FetchFn,
): Promise<Attempt> {
  let res: Response;
  try {
    res = await fetchFn(PLAYER_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": client.userAgent,
        "x-youtube-client-name": client.headerName,
        "x-youtube-client-version": String(client.context.clientVersion),
      },
      body: JSON.stringify({
        context: { client: client.context },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    return {
      kind: "error",
      message: `${client.name}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (res.status !== 200) return { kind: "error", message: `${client.name}: HTTP ${res.status}` };

  let body: Json | null;
  try {
    body = asObject(await res.json());
  } catch {
    return { kind: "error", message: `${client.name}: unparseable body` };
  }
  const playability = asObject(body?.playabilityStatus);
  if (!body || !playability)
    return { kind: "error", message: `${client.name}: no playabilityStatus` };

  const status = str(playability.status);
  const reason = str(playability.reason);
  const details = asObject(body.videoDetails);

  if (status === "OK" || (status === "LIVE_STREAM_OFFLINE" && details)) {
    if (!details) return { kind: "error", message: `${client.name}: OK without videoDetails` };
    return { kind: "ok", info: parseInfo(body, details, status === "LIVE_STREAM_OFFLINE") };
  }
  if (status === "LOGIN_REQUIRED" && BOT_RE.test(reason)) return { kind: "bot_check" };
  return { kind: "unavailable", status, reason };
}

export async function fetchPlayer(videoId: string, fetchFn: FetchFn): Promise<PlayerResult> {
  if (!VIDEO_ID_RE.test(videoId)) return { kind: "error", message: "invalid video id" };

  let sawBot = false;
  const errors: string[] = [];
  for (const client of PLAYER_CLIENTS) {
    const attempt = await tryClient(client, videoId, fetchFn);
    if (attempt.kind === "ok") return { kind: "ok", info: attempt.info, client: client.name };
    if (attempt.kind === "unavailable") return attempt;
    if (attempt.kind === "bot_check") sawBot = true;
    else errors.push(attempt.message);
  }
  if (sawBot) return { kind: "bot_check" };
  return { kind: "error", message: errors.join("; ") };
}
