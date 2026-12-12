import type { CaptionTrack, FetchFn, PlayerResult, VideoInfo } from "../types.ts";
import { PLAYER_CLIENTS, PLAYER_URL, REQUEST_TIMEOUT_MS, type PlayerClient } from "./clients.ts";
import { shortState } from "./eligibility.ts";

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

function baseLang(code: string): string {
  return (code.split("-")[0] ?? code).toLowerCase();
}

/**
 * The language of the audio the video was recorded in, when the video has several audio
 * tracks. The original track's id ends in ".4" ("en-US.4"); auto-dubbed ones end in ".10".
 * The streaming formats say the same in words, which is the fallback.
 */
function originalLanguage(body: Json, renderer: Json): string | null {
  const audio = Array.isArray(renderer.audioTracks) ? renderer.audioTracks : [];
  for (const item of audio) {
    const id = str(asObject(item)?.audioTrackId);
    if (id.endsWith(".4")) return baseLang(id.slice(0, -2));
  }
  const formats = asObject(body.streamingData)?.adaptiveFormats;
  for (const item of Array.isArray(formats) ? formats : []) {
    const track = asObject(asObject(item)?.audioTrack);
    const id = str(track?.id);
    if (!track || !id.includes(".") || track.isAutoDubbed === true) continue;
    if (track.audioIsDefault === true || /\boriginal\b/i.test(str(track.displayName))) {
      return baseLang(id.slice(0, id.lastIndexOf(".")));
    }
  }
  return null;
}

function parseTracks(body: Json): CaptionTrack[] {
  const renderer = asObject(asObject(body.captions)?.playerCaptionsTracklistRenderer);
  const raw = renderer?.captionTracks;
  if (!renderer || !Array.isArray(raw)) return [];
  const out: CaptionTrack[] = [];
  for (const item of raw) {
    const t = asObject(item);
    const baseUrl = str(t?.baseUrl);
    const languageCode = str(t?.languageCode);
    if (!t || !baseUrl || !languageCode) continue;
    out.push({ baseUrl, languageCode, kind: t.kind === "asr" ? "asr" : "manual" });
  }
  // A video with several audio tracks has captions for each dub, and one auto-generated track
  // per dub. Only tracks in the language of the original audio are the video's own speech.
  const original = originalLanguage(body, renderer);
  if (original !== null) return out.filter((t) => baseLang(t.languageCode) === original);
  // Several auto-generated tracks and no way to tell the original: trust none of them.
  if (out.filter((t) => t.kind === "asr").length > 1) return out.filter((t) => t.kind !== "asr");
  return out;
}

/**
 * Whether the picture is square or taller, read from the largest video stream, else from the
 * aspect ratio the answer states. null when the answer carries neither.
 */
function squareOrTaller(body: Json): boolean | null {
  const streaming = asObject(body.streamingData);
  let best: { width: number; height: number } | null = null;
  for (const list of [streaming?.adaptiveFormats, streaming?.formats]) {
    for (const item of Array.isArray(list) ? list : []) {
      const format = asObject(item);
      const width = num(format?.width);
      const height = num(format?.height);
      if (width === null || height === null || width <= 0 || height <= 0) continue;
      if (best === null || width * height > best.width * best.height) best = { width, height };
    }
  }
  if (best !== null) return best.height >= best.width;
  const ratio = num(streaming?.aspectRatio);
  return ratio === null || ratio <= 0 ? null : ratio <= 1;
}

function parseInfo(body: Json, details: Json, forceUpcoming: boolean): VideoInfo {
  const keywords = Array.isArray(details.keywords)
    ? details.keywords.filter((k): k is string => typeof k === "string")
    : [];
  const lengthSeconds = num(details.lengthSeconds) ?? 0;
  return {
    videoId: str(details.videoId),
    title: str(details.title),
    author: str(details.author),
    channelId: str(details.channelId),
    lengthSeconds,
    viewCount: num(details.viewCount),
    keywords,
    shortDescription: str(details.shortDescription),
    isLive: details.isLive === true,
    isLiveContent: details.isLiveContent === true,
    isUpcoming: forceUpcoming || details.isUpcoming === true,
    isPrivate: details.isPrivate === true,
    isCrawlable: typeof details.isCrawlable === "boolean" ? details.isCrawlable : null,
    musicVideoType: str(details.musicVideoType) || null,
    isShort: shortState(lengthSeconds, squareOrTaller(body)),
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
