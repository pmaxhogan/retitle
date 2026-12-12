import { isVideoId } from "./hash.ts";

const HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);
const PATH_FORMS = /^\/(?:shorts|embed|live|v)\/([^/?#]+)/;

/** A video id from what an operator typed or pasted: the bare id or any usual YouTube link. */
export function parseVideoRef(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text.length > 500) return null;
  if (isVideoId(text)) return text;

  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  let id: string | null | undefined;
  if (host === "youtu.be") id = url.pathname.split("/")[1];
  else if (HOSTS.has(host)) {
    id = url.pathname === "/watch" ? url.searchParams.get("v") : PATH_FORMS.exec(url.pathname)?.[1];
  }
  return isVideoId(id) ? id : null;
}
