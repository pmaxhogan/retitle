import { describe, expect, it } from "vitest";

import { MAX_SEGMENTS, parseSupply } from "../../../src/api/supply.ts";

const video = (over: Record<string, unknown> = {}) => ({
  title: "But what is a neural network?",
  author: "3Blue1Brown",
  channelId: "UCYO_jab_esuFRV4b17AJtAw",
  lengthSeconds: 1118,
  viewCount: 20_000_000,
  keywords: ["neural network"],
  shortDescription: "About networks.",
  isLive: false,
  isLiveContent: false,
  isUpcoming: false,
  isPrivate: false,
  isCrawlable: true,
  musicVideoType: null,
  ...over,
});

const supply = (over: Record<string, unknown> = {}) => ({
  video: video(),
  track: { languageCode: "en", kind: "asr" },
  segments: [
    [0, "this is a 3"],
    [1520, "it's sloppily written"],
  ],
  ...over,
});

describe("parseSupply: accepted shapes", () => {
  it("accepts the documented example and converts segments", () => {
    expect(parseSupply(supply())).toEqual({
      video: {
        title: "But what is a neural network?",
        author: "3Blue1Brown",
        channelId: "UCYO_jab_esuFRV4b17AJtAw",
        lengthSeconds: 1118,
        viewCount: 20_000_000,
        keywords: ["neural network"],
        shortDescription: "About networks.",
        isLive: false,
        isLiveContent: false,
        isUpcoming: false,
        isPrivate: false,
        isCrawlable: true,
        musicVideoType: null,
        isShort: null,
      },
      track: { languageCode: "en", kind: "asr" },
      segments: [
        { tMs: 0, text: "this is a 3" },
        { tMs: 1520, text: "it's sloppily written" },
      ],
    });
  });

  it.each([true, false, null])("keeps isShort %s as the supplier sent it", (isShort) => {
    const out = parseSupply(supply({ video: video({ isShort }) }));
    expect(out).toMatchObject({ video: { isShort } });
  });

  it.each(["yes", 1, {}])("refuses an isShort of %j", (isShort) => {
    expect(parseSupply(supply({ video: video({ isShort }) }))).toBeNull();
  });

  it("accepts an unavailable video", () => {
    expect(parseSupply({ unavailable: true })).toEqual({ unavailable: true });
  });

  it("accepts a video with no caption track", () => {
    expect(parseSupply(supply({ track: null, segments: [] }))).toMatchObject({
      track: null,
      segments: [],
    });
  });

  it("fills defaults for fields the response may not carry", () => {
    const sparse = {
      title: "t",
      author: "a",
      lengthSeconds: 60,
      isCrawlable: false,
    };
    const parsed = parseSupply(supply({ video: sparse }));
    expect(parsed).toMatchObject({
      video: {
        channelId: "",
        viewCount: null,
        keywords: [],
        shortDescription: "",
        isLive: false,
        isLiveContent: false,
        isUpcoming: false,
        isPrivate: false,
        isCrawlable: false,
        musicVideoType: null,
      },
    });
  });

  it("keeps a null view count and a false isCrawlable", () => {
    expect(
      parseSupply(supply({ video: video({ viewCount: null, isCrawlable: false }) })),
    ).toMatchObject({
      video: { viewCount: null, isCrawlable: false },
    });
  });

  it("takes the music type as a string, null or absent", () => {
    expect(
      parseSupply(supply({ video: video({ musicVideoType: "MUSIC_VIDEO_TYPE_OMV" }) })),
    ).toMatchObject({
      video: { musicVideoType: "MUSIC_VIDEO_TYPE_OMV" },
    });
    const { musicVideoType: _omitted, ...without } = video();
    expect(parseSupply(supply({ video: without }))).toMatchObject({
      video: { musicVideoType: null },
    });
  });

  it("cuts a long description instead of refusing it", () => {
    const parsed = parseSupply(supply({ video: video({ shortDescription: "d".repeat(900) }) }));
    expect(parsed).toMatchObject({ video: { shortDescription: "d".repeat(500) } });
  });

  it("rounds fractional numbers down", () => {
    expect(
      parseSupply(supply({ video: video({ lengthSeconds: 59.9, viewCount: 10.5 }) })),
    ).toMatchObject({
      video: { lengthSeconds: 59, viewCount: 10 },
    });
  });

  it("accepts regional language codes and the segment limit", () => {
    for (const languageCode of ["pt-BR", "zh-Hans-CN", "eng"]) {
      expect(parseSupply(supply({ track: { languageCode, kind: "manual" } }))).not.toBeNull();
    }
    const many = Array.from({ length: MAX_SEGMENTS }, (_, i) => [i, "x"]);
    expect(parseSupply(supply({ segments: many }))).not.toBeNull();
  });
});

describe("parseSupply: refused shapes", () => {
  const bad = (value: unknown) => expect(parseSupply(value)).toBeNull();

  it("refuses anything that is not an object", () => {
    for (const value of [null, undefined, 5, "x", [], [supply()]]) bad(value);
  });

  it("refuses an unavailable marker with extras or a wrong value", () => {
    bad({ unavailable: true, video: video() });
    bad({ unavailable: "yes" });
    bad({ unavailable: false });
    bad({ unavailable: 1, ...supply() });
  });

  it("refuses a missing or malformed video", () => {
    bad({ track: null, segments: [] });
    bad(supply({ video: null }));
    bad(supply({ video: [] }));
    bad(supply({ video: "x" }));
  });

  it("refuses bad titles, authors and channel ids", () => {
    bad(supply({ video: video({ title: 5 }) }));
    bad(supply({ video: video({ title: "t".repeat(301) }) }));
    bad(supply({ video: video({ author: undefined }) }));
    bad(supply({ video: video({ author: "a".repeat(301) }) }));
    bad(supply({ video: video({ channelId: 7 }) }));
    bad(supply({ video: video({ channelId: "c".repeat(101) }) }));
  });

  it("refuses bad lengths and view counts", () => {
    for (const lengthSeconds of [undefined, "600", -1, Number.NaN, Number.POSITIVE_INFINITY, 2e6]) {
      bad(supply({ video: video({ lengthSeconds }) }));
    }
    for (const viewCount of ["5", -1, Number.NaN, {}]) bad(supply({ video: video({ viewCount }) }));
  });

  it("refuses bad keywords and descriptions", () => {
    bad(supply({ video: video({ keywords: "x" }) }));
    bad(supply({ video: video({ keywords: [5] }) }));
    bad(supply({ video: video({ keywords: Array(31).fill("k") }) }));
    bad(supply({ video: video({ keywords: ["k".repeat(61)] }) }));
    bad(supply({ video: video({ shortDescription: 5 }) }));
  });

  it("requires isCrawlable to be a boolean", () => {
    const { isCrawlable: _omitted, ...without } = video();
    bad(supply({ video: without }));
    for (const isCrawlable of [null, "true", 1]) bad(supply({ video: video({ isCrawlable }) }));
  });

  it("refuses a bad music type", () => {
    for (const musicVideoType of [5, true, "m".repeat(61)]) {
      bad(supply({ video: video({ musicVideoType }) }));
    }
  });

  it("refuses non-boolean flags", () => {
    for (const key of ["isLive", "isLiveContent", "isUpcoming", "isPrivate"]) {
      bad(supply({ video: video({ [key]: "false" }) }));
      bad(supply({ video: video({ [key]: 0 }) }));
    }
  });

  it("refuses a bad track", () => {
    bad(supply({ track: undefined }));
    bad(supply({ track: "en" }));
    bad(supply({ track: { languageCode: "en", kind: "auto" } }));
    bad(supply({ track: { languageCode: "en" } }));
    bad(supply({ track: { languageCode: 5, kind: "asr" } }));
    bad(supply({ track: { languageCode: "english!", kind: "asr" } }));
    bad(supply({ track: { languageCode: "x".repeat(40), kind: "asr" } }));
    bad(supply({ track: { languageCode: "", kind: "asr" } }));
  });

  it("refuses bad segments", () => {
    bad(supply({ segments: undefined }));
    bad(supply({ segments: "x" }));
    bad(supply({ segments: [{ tMs: 0, text: "x" }] }));
    bad(supply({ segments: [[0]] }));
    bad(supply({ segments: [[0, "x", "y"]] }));
    bad(supply({ segments: [["0", "x"]] }));
    bad(supply({ segments: [[-1, "x"]] }));
    bad(supply({ segments: [[1.5, "x"]] }));
    bad(supply({ segments: [[0, 5]] }));
    bad(supply({ segments: [[0, "x".repeat(501)]] }));
    bad(supply({ segments: Array.from({ length: MAX_SEGMENTS + 1 }, (_, i) => [i, "x"]) }));
  });

  it("refuses segments without a track", () => {
    bad(supply({ track: null }));
  });
});
