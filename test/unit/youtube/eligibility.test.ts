import { describe, expect, it } from "vitest";

import type { CaptionTrack, VideoInfo } from "../../../src/types.ts";
import { SHORTS_MAX_SECONDS, shortState } from "../../../src/youtube/eligibility.ts";
import { checkEligibility, pickTrack } from "../../../src/youtube/index.ts";

const base: VideoInfo = {
  videoId: "MMzDZi_nZFo",
  title: "t",
  author: "a",
  channelId: "c",
  lengthSeconds: 300,
  viewCount: 5000,
  keywords: [],
  shortDescription: "",
  isLive: false,
  isLiveContent: false,
  isUpcoming: false,
  isPrivate: false,
  isCrawlable: true,
  musicVideoType: null,
  isShort: false,
  captionTracks: [],
};
const DAY = 86400;

describe("checkEligibility", () => {
  it("accepts an ordinary public video", () => {
    expect(checkEligibility(base, { minViews: 0 })).toEqual({ eligible: true });
  });

  it.each([
    [{ isPrivate: true }, "private", 7 * DAY],
    [{ isCrawlable: false }, "unlisted", 7 * DAY],
    [{ isCrawlable: null }, "unlisted", 7 * DAY],
    [{ isUpcoming: true }, "upcoming", 3600],
    [{ isLive: true }, "live", 3600],
    [{ musicVideoType: "MUSIC_VIDEO_TYPE_OMV" }, "music", 30 * DAY],
    [{ lengthSeconds: 19 }, "too_short", 30 * DAY],
    [{ isShort: true }, "shorts", 30 * DAY],
    [{ isShort: null }, "shape_unknown", DAY],
    [{ viewCount: 99 }, "low_views", 6 * 3600],
  ] as const)("flags %j as %s", (patch, reason, retryAfterSec) => {
    expect(checkEligibility({ ...base, ...patch }, { minViews: 100 })).toEqual({
      eligible: false,
      reason,
      retryAfterSec,
    });
  });

  it("allows exactly 20 seconds", () => {
    expect(checkEligibility({ ...base, lengthSeconds: 20 }, { minViews: 0 }).eligible).toBe(true);
  });

  it("ignores views when the floor is 0 or the count is unknown", () => {
    expect(checkEligibility({ ...base, viewCount: 0 }, { minViews: 0 }).eligible).toBe(true);
    expect(checkEligibility({ ...base, viewCount: null }, { minViews: 100 }).eligible).toBe(true);
  });

  it("applies rules in order", () => {
    const all = {
      ...base,
      isPrivate: true,
      isCrawlable: false,
      isUpcoming: true,
      isLive: true,
      musicVideoType: "x",
      lengthSeconds: 1,
      isShort: true,
      viewCount: 0,
    };
    const reasons: string[] = [];
    let info: VideoInfo = all;
    for (const clear of [
      { isPrivate: false },
      { isCrawlable: true },
      { isUpcoming: false },
      { isLive: false },
      { musicVideoType: null },
      { lengthSeconds: 100 },
      { isShort: null },
      { isShort: false },
    ]) {
      const r = checkEligibility(info, { minViews: 10 });
      if (!r.eligible) reasons.push(r.reason);
      info = { ...info, ...clear };
    }
    expect(reasons).toEqual([
      "private",
      "unlisted",
      "upcoming",
      "live",
      "music",
      "too_short",
      "shorts",
      "shape_unknown",
    ]);
    expect(checkEligibility(info, { minViews: 10 })).toMatchObject({ reason: "low_views" });
  });
});

describe("shortState", () => {
  it("is the shape for a video short enough to be a Short", () => {
    expect(shortState(60, true)).toBe(true);
    expect(shortState(60, false)).toBe(false);
    expect(shortState(SHORTS_MAX_SECONDS, true)).toBe(true);
  });

  it("is unknown for a short video whose shape nobody reported", () => {
    expect(shortState(60, null)).toBeNull();
  });

  it("is false for a longer video whatever its shape", () => {
    expect(shortState(SHORTS_MAX_SECONDS + 1, true)).toBe(false);
    expect(shortState(600, null)).toBe(false);
  });
});

const t = (languageCode: string, kind: "asr" | "manual"): CaptionTrack => ({
  baseUrl: `https://x/${languageCode}-${kind}`,
  languageCode,
  kind,
});

describe("pickTrack", () => {
  it("returns null for no tracks", () => {
    expect(pickTrack([])).toBeNull();
  });

  it("takes the asr track when it is the only one", () => {
    expect(pickTrack([t("en", "asr")])).toEqual(t("en", "asr"));
  });

  it("prefers a manual track in the spoken language", () => {
    expect(pickTrack([t("en", "asr"), t("en", "manual")])).toEqual(t("en", "manual"));
  });

  it("compares base languages", () => {
    expect(pickTrack([t("pt", "asr"), t("pt-BR", "manual")])).toEqual(t("pt-BR", "manual"));
    expect(pickTrack([t("en-GB", "asr"), t("EN", "manual")])).toEqual(t("EN", "manual"));
  });

  it("ignores manual tracks in other languages when an asr track exists", () => {
    const tracks = [t("de", "manual"), t("fr", "manual"), t("en", "asr")];
    expect(pickTrack(tracks)).toEqual(t("en", "asr"));
  });

  it("takes the first manual track without an asr track", () => {
    expect(pickTrack([t("de", "manual"), t("fr", "manual")])).toEqual(t("de", "manual"));
  });
});
