// Parser for the YouTube Atom documents that arrive both as WebSub push bodies and as
// channel feeds. Workers have no DOMParser, so this is plain string matching; it is
// deliberately forgiving and never throws.

export interface FeedEntry {
  videoId: string;
  channelId: string | null;
  /** Epoch ms, or null when absent or unparsable. */
  published: number | null;
  updated: number | null;
  title: string | null;
}

const MAX_ENTRIES = 50;
const MAX_INPUT_CHARS = 512 * 1024;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
// Only real <entry> elements: <at:deleted-entry> never matches the leading "<entry".
const ENTRY = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      return String.fromCodePoint(code);
    }
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

function tagText(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(block);
  if (!match) return null;
  const raw = match[1] ?? "";
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  return cdata ? (cdata[1] ?? "") : decodeEntities(raw);
}

function parseTime(value: string | null): number | null {
  if (!value) return null;
  // Feeds carry nanosecond fractions; keep at most millisecond precision.
  const trimmed = value.trim().replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function parseFeed(xml: string): FeedEntry[] {
  if (typeof xml !== "string" || xml.length > MAX_INPUT_CHARS) return [];
  const entries: FeedEntry[] = [];
  try {
    for (const match of xml.matchAll(ENTRY)) {
      if (entries.length >= MAX_ENTRIES) break;
      const block = match[1] ?? "";
      const videoId = tagText(block, "yt:videoId")?.trim() ?? "";
      if (!VIDEO_ID.test(videoId)) continue;
      const channel = tagText(block, "yt:channelId")?.trim() ?? "";
      const title = tagText(block, "title");
      entries.push({
        videoId,
        channelId: CHANNEL_ID.test(channel) ? channel : null,
        published: parseTime(tagText(block, "published")),
        updated: parseTime(tagText(block, "updated")),
        title: title === null ? null : title.trim(),
      });
    }
  } catch {
    // Return whatever parsed before the failure.
  }
  return entries;
}
