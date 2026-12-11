import type { FetchFn } from "./types.ts";
import { sha256Hex } from "./util/hash.ts";

const TIMEOUT_MS = 3000;
const USER_AGENT = "retitle (+https://github.com/pmaxhogan/retitle)";

export type CommunityState = "yes" | "no" | "unknown";

/**
 * Does DeArrow already have a community title for this video? Uses the hash-prefix
 * endpoint so DeArrow never learns which video is asked about, and never keeps its text.
 */
export async function communityTitleState(
  videoId: string,
  fetchFn: FetchFn,
  apiBase: string,
): Promise<CommunityState> {
  const prefix = (await sha256Hex(videoId)).slice(0, 4);
  let response: Response;
  try {
    response = await fetchFn(`${apiBase}/api/branding/${prefix}`, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return "unknown";
  }
  if (response.status === 404) return "no";
  if (response.status !== 200) return "unknown";

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return "unknown";
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return "unknown";

  const entry = Object.hasOwn(body, videoId) ? (body as Record<string, unknown>)[videoId] : null;
  if (entry === null || typeof entry !== "object") return "no";
  const titles = (entry as { titles?: unknown }).titles;
  if (!Array.isArray(titles)) return "no";
  const first: unknown = titles[0];
  if (first === null || typeof first !== "object") return "no";
  // A title the community voted down does not count; an original-flagged one does (they
  // decided the original title stands).
  const { locked, votes } = first as { locked?: unknown; votes?: unknown };
  return locked === true || (typeof votes === "number" && votes >= 0) ? "yes" : "no";
}
