// Timing rules for generating titles ahead of demand.

/** Automatic captions usually are not available in the first minutes after upload. */
export const CAPTION_WAIT_MS = 20 * 60_000;
/** Older videos are not new uploads (a hub push also fires when metadata is edited). */
export const MAX_VIDEO_AGE_MS = 3 * 24 * 3_600_000;

export function firstAttemptAt(published: number | null, now: number): number {
  if (published === null) return now + CAPTION_WAIT_MS;
  return Math.max(now, published + CAPTION_WAIT_MS);
}

export function isTooOld(published: number | null, now: number): boolean {
  return published !== null && now - published > MAX_VIDEO_AGE_MS;
}

/** now + interval, plus a stable per-channel offset in [0, interval / 4) so polls spread out. */
export function nextPollAt(now: number, channelId: string, intervalMs: number): number {
  let hash = 0;
  for (let i = 0; i < channelId.length; i++) {
    hash = (Math.imul(hash, 31) + channelId.charCodeAt(i)) >>> 0;
  }
  const span = Math.floor(intervalMs / 4);
  return now + intervalMs + (span > 0 ? hash % span : 0);
}
