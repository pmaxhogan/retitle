import type { Eligibility, VideoInfo } from "../types.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Shorts run up to three minutes; the few seconds on top allow for rounding. */
export const SHORTS_MAX_SECONDS = 185;

/**
 * Whether a video is a Short: short enough, and square or taller. `squareOrTaller` is null
 * when the shape is not known, and then so is the answer for a video that is short enough.
 */
export function shortState(lengthSeconds: number, squareOrTaller: boolean | null): boolean | null {
  return lengthSeconds > SHORTS_MAX_SECONDS ? false : squareOrTaller;
}

/** First match wins. Unlisted videos report isCrawlable false; a missing value counts as not public. */
export function checkEligibility(info: VideoInfo, opts: { minViews: number }): Eligibility {
  if (info.isPrivate) return { eligible: false, reason: "private", retryAfterSec: 7 * DAY };
  if (info.isCrawlable !== true)
    return { eligible: false, reason: "unlisted", retryAfterSec: 7 * DAY };
  if (info.isUpcoming) return { eligible: false, reason: "upcoming", retryAfterSec: HOUR };
  if (info.isLive) return { eligible: false, reason: "live", retryAfterSec: HOUR };
  if (info.musicVideoType) return { eligible: false, reason: "music", retryAfterSec: 30 * DAY };
  if (info.lengthSeconds < 20)
    return { eligible: false, reason: "too_short", retryAfterSec: 30 * DAY };
  // Shorts never get a title. One whose shape nobody reported is left alone too, and asked
  // about again sooner, so that a later read which does see the shape can settle it.
  if (info.isShort === true) return { eligible: false, reason: "shorts", retryAfterSec: 30 * DAY };
  if (info.isShort === null)
    return { eligible: false, reason: "shape_unknown", retryAfterSec: DAY };
  if (opts.minViews > 0 && info.viewCount !== null && info.viewCount < opts.minViews) {
    return { eligible: false, reason: "low_views", retryAfterSec: 6 * HOUR };
  }
  return { eligible: true };
}
