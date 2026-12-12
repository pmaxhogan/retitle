import type { SuppliedVideo, SupplyData, TranscriptSegment } from "../types.ts";

export const MAX_SEGMENTS = 12_000;
const MAX_TEXT = 300;
const MAX_DESCRIPTION = 500;
const MAX_KEYWORDS = 30;
const MAX_KEYWORD = 60;
const MAX_SEGMENT_TEXT = 500;
const MAX_ID = 100;
const MAX_MUSIC_TYPE = 60;
const MAX_LENGTH_SECONDS = 1_000_000;
const LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

/** A boolean field that may be absent (then `fallback`). Anything else is malformed. */
function flag(value: unknown, fallback: boolean): boolean | undefined {
  if (value === undefined) return fallback;
  return typeof value === "boolean" ? value : undefined;
}

function parseVideo(raw: unknown): SuppliedVideo | null {
  if (!isObject(raw)) return null;
  const title = text(raw["title"], MAX_TEXT);
  const author = text(raw["author"], MAX_TEXT);
  const channelId = raw["channelId"] === undefined ? "" : text(raw["channelId"], MAX_ID);
  const length = raw["lengthSeconds"];
  if (title === null || author === null || channelId === null) return null;
  if (typeof length !== "number" || !Number.isFinite(length)) return null;
  if (length < 0 || length > MAX_LENGTH_SECONDS) return null;

  const views = raw["viewCount"];
  if (
    views !== undefined &&
    views !== null &&
    !(typeof views === "number" && Number.isFinite(views) && views >= 0)
  ) {
    return null;
  }

  const keywords = raw["keywords"] ?? [];
  if (
    !Array.isArray(keywords) ||
    keywords.length > MAX_KEYWORDS ||
    !keywords.every((k) => typeof k === "string" && k.length <= MAX_KEYWORD)
  ) {
    return null;
  }

  // A long description is cut, not refused: the client was only asked for the first 500.
  const description = raw["shortDescription"] ?? "";
  if (typeof description !== "string") return null;

  const isLive = flag(raw["isLive"], false);
  const isLiveContent = flag(raw["isLiveContent"], false);
  const isUpcoming = flag(raw["isUpcoming"], false);
  const isPrivate = flag(raw["isPrivate"], false);
  // Required and never null: a missing value would silently pass for "not public".
  const crawlable = raw["isCrawlable"];
  const musicRaw = raw["musicVideoType"] ?? null;
  const music = musicRaw === null ? null : text(musicRaw, MAX_MUSIC_TYPE);
  if (typeof crawlable !== "boolean" || (musicRaw !== null && music === null)) return null;
  // Optional: a client that cannot tell leaves it out, and the server then decides by length.
  const short = raw["isShort"] ?? null;
  if (short !== null && typeof short !== "boolean") return null;
  if (
    isLive === undefined ||
    isLiveContent === undefined ||
    isUpcoming === undefined ||
    isPrivate === undefined
  ) {
    return null;
  }

  return {
    title,
    author,
    channelId,
    lengthSeconds: Math.floor(length),
    viewCount: typeof views === "number" ? Math.floor(views) : null,
    keywords: keywords as string[],
    shortDescription: description.slice(0, MAX_DESCRIPTION),
    isLive,
    isLiveContent,
    isUpcoming,
    isPrivate,
    isCrawlable: crawlable,
    musicVideoType: music,
    isShort: short,
  };
}

function parseTrack(raw: unknown): { languageCode: string; kind: "asr" | "manual" } | null | false {
  if (raw === null) return null;
  if (!isObject(raw)) return false;
  const language = raw["languageCode"];
  const kind = raw["kind"];
  if (typeof language !== "string" || language.length > 35 || !LANGUAGE_RE.test(language)) {
    return false;
  }
  if (kind !== "asr" && kind !== "manual") return false;
  return { languageCode: language, kind };
}

function parseSegments(raw: unknown): TranscriptSegment[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_SEGMENTS) return null;
  const out: TranscriptSegment[] = [];
  for (const item of raw as unknown[]) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [start, words] = item as [unknown, unknown];
    if (typeof start !== "number" || !Number.isInteger(start) || start < 0) return null;
    if (typeof words !== "string" || words.length > MAX_SEGMENT_TEXT) return null;
    out.push({ tMs: start, text: words });
  }
  return out;
}

/** Checks a `supply` object cheaply and strictly. null means malformed (bad_supply). */
export function parseSupply(raw: unknown): SupplyData | null {
  if (!isObject(raw)) return null;
  if (raw["unavailable"] === true) {
    return Object.keys(raw).length === 1 ? { unavailable: true } : null;
  }
  if (raw["unavailable"] !== undefined) return null;

  const video = parseVideo(raw["video"]);
  const track = parseTrack(raw["track"]);
  const segments = parseSegments(raw["segments"]);
  if (video === null || track === false || segments === null) return null;
  // Segments without a track to say what they are (or the reverse) is a confused client.
  if (track === null && segments.length > 0) return null;
  return { video, track, segments };
}
