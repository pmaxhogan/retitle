import type { Eligibility, VideoInfo } from "../types.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;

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
  if (opts.minViews > 0 && info.viewCount !== null && info.viewCount < opts.minViews) {
    return { eligible: false, reason: "low_views", retryAfterSec: 6 * HOUR };
  }
  return { eligible: true };
}
