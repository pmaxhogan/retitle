import { describe, expect, it } from "vitest";

import {
  breakerDuration,
  errorBackoff,
  leaseBackoff,
  noneBackoff,
} from "../../../src/store/backoff.ts";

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
  it("starts at 10 minutes, doubles, and stops at 6 hours", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 99].map(breakerDuration)).toEqual([
      10 * MIN,
      20 * MIN,
      40 * MIN,
      80 * MIN,
      160 * MIN,
      320 * MIN,
      6 * HOUR,
      6 * HOUR,
      6 * HOUR,
    ]);
  });

  it("treats a count below one as the first block", () => {
    expect(breakerDuration(0)).toBe(10 * MIN);
  });
});

describe("leaseBackoff", () => {
  it("is 10 minutes after the first lease, doubles, and stops at 6 hours", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 99].map(leaseBackoff)).toEqual([
      10 * MIN,
      20 * MIN,
      40 * MIN,
      80 * MIN,
      160 * MIN,
      320 * MIN,
      6 * HOUR,
      6 * HOUR,
    ]);
  });

  it("treats a count below one as the first lease", () => {
    expect(leaseBackoff(0)).toBe(10 * MIN);
  });
});
