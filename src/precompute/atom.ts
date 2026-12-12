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
  /** The entry links to the video's Shorts page. */
  isShort: boolean;
}

const MAX_ENTRIES = 50;
const MAX_INPUT_CHARS = 512 * 1024;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;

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

/**
 * Inner text of the first `<tag ...>...</tag>` at or after `from`, found with indexOf so the
 * cost stays linear however many unclosed tags the input holds. `end` is where scanning resumes.
 */
function element(text: string, tag: string, from: number): { inner: string; end: number } | null {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let at = text.indexOf(open, from);
  while (at !== -1) {
    const next = text[at + open.length];
    // Skip look-alikes such as <entry-foo> or <at:deleted-entry>.
    if (next === ">" || next === " " || next === "\t" || next === "\n" || next === "\r") {
      const tagEnd = text.indexOf(">", at);
      if (tagEnd === -1) return null;
      const closeAt = text.indexOf(close, tagEnd);
      if (closeAt === -1) return null;
      return { inner: text.slice(tagEnd + 1, closeAt), end: closeAt + close.length };
    }
    at = text.indexOf(open, at + open.length);
  }
  return null;
}

function tagText(block: string, tag: string): string | null {
  const found = element(block, tag, 0);
  if (!found) return null;
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(found.inner);
  return cdata ? (cdata[1] ?? "") : decodeEntities(found.inner);
}

function parseTime(value: string | null): number | null {
  if (!value) return null;
  // Feeds carry nanosecond fractions; keep at most millisecond precision.
  const trimmed = value.trim().replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether the entry carries a link to the video's Shorts page, which is how the channel feed
 * and the push body mark a Short. Plain indexOf, so the cost stays linear.
 */
function linksToShorts(block: string, videoId: string): boolean {
  let at = block.indexOf("<link");
  while (at !== -1) {
    const end = block.indexOf(">", at);
    if (end === -1) return false;
    if (block.slice(at, end).includes(`/shorts/${videoId}`)) return true;
    at = block.indexOf("<link", end);
  }
  return false;
}

export function parseFeed(xml: string): FeedEntry[] {
  if (typeof xml !== "string" || xml.length > MAX_INPUT_CHARS) return [];
  const entries: FeedEntry[] = [];
  try {
    let pos = 0;
    while (entries.length < MAX_ENTRIES) {
      // Stop at the first entry that never closes: nothing after it can parse either.
      const found = element(xml, "entry", pos);
      if (!found) break;
      pos = found.end;
      const block = found.inner;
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
        isShort: linksToShorts(block, videoId),
      });
    }
  } catch {
    // Return whatever parsed before the failure.
  }
  return entries;
}
