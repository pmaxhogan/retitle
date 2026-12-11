// Extract YouTube channel ids from whatever a user pastes: bare ids, channel URLs, OPML,
// Google Takeout subscriptions.csv or feed URLs, mixed freely.

const MAX_INPUT_CHARS = 2 * 1024 * 1024;
const MAX_CHANNELS = 5000;
const MAX_UNRESOLVED = 50;
const MAX_UNRESOLVED_LEN = 100;

// A channel id delimited by anything that is not an id character, so it matches in URLs,
// attributes and CSV cells alike.
const CHANNEL_ID = /(?<![A-Za-z0-9_-])UC[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;
// Handles (not preceded by a character that would make it an email address).
const HANDLE = /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9._-]{3,100})/g;
const LEGACY_URL = /youtube\.com\/(c|user)\/([^\s/?#"'<>,&]+)/gi;

export function parseChannelList(text: string): { channelIds: string[]; unresolved: string[] } {
  const input = text.length > MAX_INPUT_CHARS ? text.slice(0, MAX_INPUT_CHARS) : text;

  const seen = new Set<string>();
  for (const m of input.matchAll(CHANNEL_ID)) {
    if (seen.size >= MAX_CHANNELS) break;
    seen.add(m[0]);
  }

  const unresolved = new Set<string>();
  const add = (value: string): void => {
    if (unresolved.size < MAX_UNRESOLVED) unresolved.add(value.slice(0, MAX_UNRESOLVED_LEN));
  };
  // Keep first-seen order across both kinds by scanning positions.
  const found: Array<{ at: number; value: string }> = [];
  for (const m of input.matchAll(HANDLE)) found.push({ at: m.index, value: `@${m[1]}` });
  for (const m of input.matchAll(LEGACY_URL)) {
    found.push({ at: m.index, value: `/${(m[1] ?? "").toLowerCase()}/${m[2]}` });
  }
  found.sort((a, b) => a.at - b.at);
  for (const f of found) add(f.value);

  return { channelIds: [...seen], unresolved: [...unresolved] };
}
