import { describe, it, expect } from "vitest";

import {
  CAPTION_WAIT_MS,
  MAX_VIDEO_AGE_MS,
  firstAttemptAt,
  isTooOld,
  nextPollAt,
} from "../../../src/precompute/schedule.ts";

const CH = "UCabcdefghijklmnopqrstuv";

describe("schedule", () => {
  it("exposes the documented constants", () => {
    expect(CAPTION_WAIT_MS).toBe(1_200_000);
    expect(MAX_VIDEO_AGE_MS).toBe(259_200_000);
  });

  it("waits for captions after a fresh upload", () => {
    expect(firstAttemptAt(1000, 2000)).toBe(1000 + CAPTION_WAIT_MS);
  });

  it("does not schedule in the past for an older upload", () => {
    expect(firstAttemptAt(1000, 10 * CAPTION_WAIT_MS)).toBe(10 * CAPTION_WAIT_MS);
  });

  it("waits from now when the publish time is unknown", () => {
    expect(firstAttemptAt(null, 5000)).toBe(5000 + CAPTION_WAIT_MS);
  });

  it("flags only known, old videos", () => {
    const now = 10 * MAX_VIDEO_AGE_MS;
    expect(isTooOld(null, now)).toBe(false);
    expect(isTooOld(now - MAX_VIDEO_AGE_MS, now)).toBe(false);
    expect(isTooOld(now - MAX_VIDEO_AGE_MS - 1, now)).toBe(true);
    expect(isTooOld(now - 1000, now)).toBe(false);
  });

  it("adds a deterministic jitter below a quarter interval", () => {
    const interval = 3_600_000;
    const a = nextPollAt(0, CH, interval);
    expect(a).toBe(nextPollAt(0, CH, interval));
    expect(a).toBeGreaterThanOrEqual(interval);
    expect(a).toBeLessThan(interval + interval / 4);
    expect(nextPollAt(500, CH, interval)).toBe(a + 500);
  });

  it("spreads different channels", () => {
    const offsets = new Set(
      Array.from({ length: 20 }, (_, i) => nextPollAt(0, `UC${String(i).padStart(22, "x")}`, 1e6)),
    );
    expect(offsets.size).toBeGreaterThan(10);
  });

  it("has no jitter for tiny intervals", () => {
    expect(nextPollAt(10, CH, 3)).toBe(13);
    expect(nextPollAt(10, CH, 0)).toBe(10);
  });
});
