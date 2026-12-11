import { describe, expect, it } from "vitest";

import { breakerDuration, errorBackoff, noneBackoff } from "../../../src/store/backoff.ts";

const MIN = 60;
const HOUR = 3600;
const DAY = 86400;

describe("noneBackoff", () => {
  it("climbs 15 min, 1 h, 6 h, 24 h, 7 d and then stays", () => {
    const steps = [1, 2, 3, 4, 5, 6, 50].map((n) => noneBackoff("no_transcript", n));
    expect(steps).toEqual([15 * MIN, HOUR, 6 * HOUR, DAY, 7 * DAY, 7 * DAY, 7 * DAY]);
    expect(noneBackoff("failed", 2)).toBe(HOUR);
  });

  it("treats zero or negative attempts as the first", () => {
    expect(noneBackoff("failed", 0)).toBe(15 * MIN);
    expect(noneBackoff("failed", -3)).toBe(15 * MIN);
  });

  it("does not apply to verdicts that are not transient", () => {
    for (const reason of ["community", "ineligible", "declined"] as const) {
      expect(noneBackoff(reason, 9)).toBe(0);
    }
  });
});

describe("errorBackoff", () => {
  it("starts at 5 minutes and then climbs the same ladder", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 99].map(errorBackoff)).toEqual([
      5 * MIN,
      15 * MIN,
      HOUR,
      6 * HOUR,
      DAY,
      7 * DAY,
      7 * DAY,
      7 * DAY,
    ]);
  });
});

describe("breakerDuration", () => {
  it("starts at 5 minutes, doubles, and stops at an hour", () => {
    expect([1, 2, 3, 4, 5, 20].map(breakerDuration)).toEqual([
      5 * MIN,
      10 * MIN,
      20 * MIN,
      40 * MIN,
      HOUR,
      HOUR,
    ]);
  });

  it("treats a count below one as the first block", () => {
    expect(breakerDuration(0)).toBe(5 * MIN);
  });
});
