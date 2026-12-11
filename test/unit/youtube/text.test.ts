import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { TranscriptSegment } from "../../../src/types.ts";
import { buildTranscriptText, fetchTranscript } from "../../../src/youtube/index.ts";
import { formatTime } from "../../../src/youtube/text.ts";

const seg = (tMs: number, text: string): TranscriptSegment => ({ tMs, text });

/** A deterministic long transcript: one 4 s segment of ~60 chars every 4 s. */
function longSegments(count: number): TranscriptSegment[] {
  return Array.from({ length: count }, (_, i) =>
    seg(
      i * 4000,
      `segment number ${String(i).padStart(5, "0")} carries some filler words to pad it out`,
    ),
  );
}

describe("buildTranscriptText: cleaning", () => {
  it("removes sound tags, speaker markers and extra whitespace", () => {
    const r = buildTranscriptText(
      [
        seg(0, "[Music]"),
        seg(1000, ">> Hello   there (upbeat music)"),
        seg(2000, "[Applause] friends [Laughter]"),
        seg(3000, "(soft piano)"),
      ],
      60,
    );
    expect(r).toEqual({
      text: "Hello there friends",
      speechChars: "Hello there friends".length,
      sampled: false,
    });
  });

  it("drops a segment identical to the previous one", () => {
    const r = buildTranscriptText(
      [seg(0, "same line"), seg(1, "same line"), seg(2, "other"), seg(3, "same line")],
      10,
    );
    expect(r.text).toBe("same line other same line");
  });

  it("returns empty text when nothing survives cleaning", () => {
    expect(buildTranscriptText([seg(0, "[Music]")], 10)).toEqual({
      text: "",
      speechChars: 0,
      sampled: false,
    });
  });

  it("keeps a real transcript whole when it fits", async () => {
    const body = readFileSync(
      new URL("../../fixtures/json3-many-tracks-18min.json", import.meta.url).pathname,
      "utf8",
    );
    const parsed = await fetchTranscript(
      { baseUrl: "https://www.youtube.com/api/timedtext?a=1", languageCode: "en", kind: "asr" },
      async () => new Response(body),
    );
    if (parsed.kind !== "ok") throw new Error("expected ok");
    const r = buildTranscriptText(parsed.segments, 1120);
    expect(r.sampled).toBe(false);
    expect(r.speechChars).toBe(r.text.length);
  });

  it("counts exactly the budget as fitting", () => {
    const r = buildTranscriptText([seg(0, "a".repeat(100))], 10, 100);
    expect(r.sampled).toBe(false);
  });
});

describe("buildTranscriptText: sampling", () => {
  const segments = longSegments(2000); // ~2h13m, ~140k chars
  const lengthSeconds = 8000;

  it("stays near the budget and reports the full speech size", () => {
    const r = buildTranscriptText(segments, lengthSeconds);
    expect(r.sampled).toBe(true);
    expect(r.speechChars).toBeGreaterThan(100000);
    expect(r.text.length).toBeLessThanOrEqual(32000 * 1.05);
    expect(r.text.length).toBeGreaterThan(32000 * 0.9);
  });

  it("starts with a note, then the opening verbatim", () => {
    const r = buildTranscriptText(segments, lengthSeconds);
    const [note, rest] = [r.text.split("\n")[0], r.text.split("\n").slice(1).join("\n")];
    expect(note).toBe("(sampled transcript: opening, 12 excerpts and ending of a 2h13m video)");
    expect(rest.startsWith("segment number 00000 carries")).toBe(true);
    expect(rest).toContain(" [...] ");
  });

  it("ends with the tail verbatim", () => {
    const r = buildTranscriptText(segments, lengthSeconds);
    expect(r.text.endsWith("filler words to pad it out")).toBe(true);
    expect(r.text).toContain("segment number 01999");
  });

  it("places 12 excerpts at increasing, evenly spaced times with time markers", () => {
    const r = buildTranscriptText(segments, lengthSeconds);
    const markers = [...r.text.matchAll(/ \[\.\.\.\] \[(?:(\d+):)?(\d+):(\d{2})\] /g)].map(
      (m) => Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]),
    );
    expect(markers).toHaveLength(12);
    for (let i = 1; i < markers.length; i++) {
      expect(markers[i]).toBeGreaterThan(markers[i - 1] ?? 0);
    }
    const gaps = markers.slice(1).map((m, i) => m - (markers[i] ?? 0));
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    for (const g of gaps) expect(Math.abs(g - mean)).toBeLessThan(mean * 0.1);
  });

  it("uses time, not characters, to place excerpts", () => {
    // First half of the video is dense (many chars per second), second half sparse.
    const dense = Array.from({ length: 1000 }, (_, i) =>
      seg(i * 1000, `dense ${i} ${"x".repeat(100)}`),
    );
    const sparse = Array.from({ length: 1000 }, (_, i) =>
      seg(1_000_000 + i * 9000, `sparse ${i} ${"y".repeat(10)}`),
    );
    const r = buildTranscriptText([...dense, ...sparse], 10000);
    expect(r.sampled).toBe(true);
    const mids = [...r.text.matchAll(/\[(\d+):(\d{2})(?::(\d{2}))?\] /g)].map((m) =>
      m[3]
        ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
        : Number(m[1]) * 60 + Number(m[2]),
    );
    expect(mids.length).toBeGreaterThanOrEqual(10);
    // Character-spaced windows would all sit in the dense first 1000 s.
    expect(mids.filter((s) => s > 1000).length).toBeGreaterThanOrEqual(4);
  });

  it("is deterministic", () => {
    expect(buildTranscriptText(segments, lengthSeconds)).toEqual(
      buildTranscriptText(segments, lengthSeconds),
    );
  });

  it("honours a custom budget", () => {
    const r = buildTranscriptText(segments, lengthSeconds, 5000);
    expect(r.sampled).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(5000 * 1.05);
  });

  it("describes shorter videos in minutes and seconds", () => {
    const long = (n: number): TranscriptSegment[] => longSegments(n);
    expect(buildTranscriptText(long(600), 1080, 5000).text).toContain("of a 18m video)");
    expect(buildTranscriptText(long(600), 45, 5000).text).toContain("of a 45s video)");
    expect(buildTranscriptText(long(600), 3600, 5000).text).toContain("of a 1h00m video)");
  });

  it("copes with a transcript just over budget (no room for a middle)", () => {
    const r = buildTranscriptText(
      [seg(0, "word ".repeat(300).trim()), seg(5000, "tail ".repeat(300).trim())],
      60,
      2500,
    );
    expect(r.sampled).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(2500 * 1.05);
  });

  it("copes with a single huge segment and with all-zero timestamps", () => {
    const one = buildTranscriptText([seg(0, "lorem ipsum ".repeat(5000))], 600);
    expect(one.sampled).toBe(true);
    expect(one.text.length).toBeLessThanOrEqual(32000 * 1.05);
    const zero = buildTranscriptText(
      longSegments(1000).map((s) => ({ ...s, tMs: 0 })),
      600,
    );
    expect(zero.text.length).toBeLessThanOrEqual(32000 * 1.05);
  });

  it("truncates an oversized middle segment instead of overflowing", () => {
    const segs = [
      ...longSegments(300),
      seg(2_000_000, "z".repeat(10000)),
      ...longSegments(300).map((s) => ({ ...s, tMs: s.tMs + 3_000_000 })),
    ];
    const r = buildTranscriptText(segs, 6000, 8000);
    expect(r.text.length).toBeLessThanOrEqual(8000 * 1.05);
  });
});

describe("formatTime", () => {
  it("uses m:ss under an hour and h:mm:ss above", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(754_000)).toBe("12:34");
    expect(formatTime(3_723_000)).toBe("1:02:03");
    expect(formatTime(-5)).toBe("0:00");
  });
});
