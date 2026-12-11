import type { CaptionTrack, FetchFn, TranscriptResult, TranscriptSegment } from "../types.ts";
import { IOS_CLIENT, REQUEST_TIMEOUT_MS } from "./clients.ts";

/** Pull segments out of a json3 timedtext body. Returns null when the shape is wrong. */
function parseJson3(body: string): TranscriptSegment[] | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  const events = (data as { events?: unknown } | null)?.events;
  if (!Array.isArray(events)) return null;

  const out: TranscriptSegment[] = [];
  for (const ev of events as Array<{ tStartMs?: unknown; segs?: unknown }>) {
    // Events without segs are window definitions, not text.
    if (!ev || !Array.isArray(ev.segs)) continue;
    const text = (ev.segs as Array<{ utf8?: unknown }>)
      .map((s) => (typeof s?.utf8 === "string" ? s.utf8 : ""))
      .join("")
      .replace(/\r?\n/g, " ")
      .trim();
    if (!text) continue;
    out.push({ tMs: typeof ev.tStartMs === "number" ? ev.tStartMs : 0, text });
  }
  return out;
}

export async function fetchTranscript(
  track: CaptionTrack,
  fetchFn: FetchFn,
): Promise<TranscriptResult> {
  let url: URL;
  try {
    url = new URL(track.baseUrl);
  } catch {
    return { kind: "error", message: "invalid caption url" };
  }
  // The URL comes out of a player response. Only ever follow it to YouTube.
  if (url.protocol !== "https:" || !/(^|\.)youtube\.com$/.test(url.hostname) || url.port) {
    return { kind: "error", message: "caption url is not on youtube.com" };
  }
  // Some clients hand out fmt=srv3 (XML) URLs; set rather than append.
  url.searchParams.set("fmt", "json3");

  let body: string;
  try {
    const res = await fetchFn(url.toString(), {
      headers: { "user-agent": IOS_CLIENT.userAgent },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status !== 200) return { kind: "error", message: `HTTP ${res.status}` };
    body = await res.text();
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
  // A refused request can come back as 200 with no body. That says nothing about the video.
  if (!body.trim()) return { kind: "error", message: "empty caption response" };

  const segments = parseJson3(body);
  if (!segments) return { kind: "error", message: "transcript is not json3" };
  if (segments.length === 0) return { kind: "empty" };
  return { kind: "ok", segments };
}
