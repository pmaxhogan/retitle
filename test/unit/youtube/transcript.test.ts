import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { CaptionTrack, FetchFn } from "../../../src/types.ts";
import { fetchTranscript } from "../../../src/youtube/index.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../fixtures/${name}`, import.meta.url).pathname, "utf8");

const track: CaptionTrack = {
  baseUrl: "https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=srv3&kind=asr",
  languageCode: "en",
  kind: "asr",
};

function once(res: Response | Error): { fn: FetchFn; urls: string[]; inits: RequestInit[] } {
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const fn: FetchFn = async (url, init) => {
    urls.push(url);
    inits.push(init ?? {});
    if (res instanceof Error) throw res;
    return res;
  };
  return { fn, urls, inits };
}

describe("fetchTranscript", () => {
  it("replaces fmt rather than appending, and sends the IOS user-agent", async () => {
    const { fn, urls, inits } = once(new Response(fixture("json3-asr-only-short.json")));
    await fetchTranscript(track, fn);
    const u = new URL(urls[0] ?? "");
    expect(u.searchParams.getAll("fmt")).toEqual(["json3"]);
    expect(u.searchParams.get("lang")).toBe("en");
    expect((inits[0]?.headers as Record<string, string>)["user-agent"]).toContain(
      "com.google.ios.youtube",
    );
    expect(inits[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("parses segments, skipping window events and joining segs", async () => {
    const r = await fetchTranscript(
      track,
      once(new Response(fixture("json3-asr-and-manual.json"))).fn,
    );
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.segments.length).toBeGreaterThan(5);
    expect(r.segments[0]?.tMs).toBe(160);
    expect(r.segments[0]?.text).toBe(
      "It's the end of an era. Benjamin Netanyahu, Israel's longest serving",
    );
    for (const s of r.segments) {
      expect(s.text).toBe(s.text.trim());
      expect(s.text).not.toContain("\n");
      expect(s.text.length).toBeGreaterThan(0);
    }
  });

  it("parses the other json3 fixtures", async () => {
    for (const name of [
      "json3-asr-only-short.json",
      "json3-many-tracks-18min.json",
      "json3-android-srv3-url.json",
    ]) {
      const r = await fetchTranscript(track, once(new Response(fixture(name))).fn);
      expect(r.kind).toBe("ok");
    }
  });

  it("returns error, not garbage, for the srv3 XML body", async () => {
    const r = await fetchTranscript(track, once(new Response(fixture("srv3-sample.xml"))).fn);
    expect(r.kind).toBe("error");
  });

  it("treats an empty body as a failed request, not as a video without text", async () => {
    expect((await fetchTranscript(track, once(new Response("")).fn)).kind).toBe("error");
    expect((await fetchTranscript(track, once(new Response("  \n")).fn)).kind).toBe("error");
  });

  it("only follows caption urls to youtube.com over https", async () => {
    for (const baseUrl of [
      "http://www.youtube.com/api/timedtext?v=abc",
      "https://youtube.com.example.org/api/timedtext?v=abc",
      "https://notyoutube.com/api/timedtext",
      "https://www.youtube.com:8443/api/timedtext",
      "https://user@example.org/api/timedtext",
    ]) {
      const { fn, urls } = once(new Response("{}"));
      const r = await fetchTranscript({ ...track, baseUrl }, fn);
      expect(r.kind).toBe("error");
      expect(urls).toHaveLength(0);
    }
  });

  it("returns empty for a transcript with no segments", async () => {
    const noSegs = JSON.stringify({ events: [{ tStartMs: 0, id: 1 }] });
    expect((await fetchTranscript(track, once(new Response(noSegs)).fn)).kind).toBe("empty");
    const blank = JSON.stringify({
      events: [{ tStartMs: 0, segs: [{ utf8: "\n" }, { utf8: " " }] }],
    });
    expect((await fetchTranscript(track, once(new Response(blank)).fn)).kind).toBe("empty");
  });

  it("returns error for HTTP failures, network errors and bad JSON", async () => {
    expect((await fetchTranscript(track, once(new Response("x", { status: 429 })).fn)).kind).toBe(
      "error",
    );
    const net = await fetchTranscript(track, once(new Error("reset")).fn);
    expect(net).toEqual({ kind: "error", message: "reset" });
    expect((await fetchTranscript(track, once(new Response("{bad")).fn)).kind).toBe("error");
    expect((await fetchTranscript(track, once(new Response('{"events":5}')).fn)).kind).toBe(
      "error",
    );
    expect((await fetchTranscript(track, once(new Response("null")).fn)).kind).toBe("error");
  });

  it("returns error for a malformed track url without a request", async () => {
    const { fn, urls } = once(new Response("{}"));
    const r = await fetchTranscript({ ...track, baseUrl: "not a url" }, fn);
    expect(r.kind).toBe("error");
    expect(urls).toHaveLength(0);
  });

  it("tolerates odd event and seg shapes", async () => {
    const body = JSON.stringify({
      events: [
        null,
        { segs: [{ utf8: "hi\r\nthere" }, null, { utf8: 5 }] },
        { tStartMs: 10, segs: [{ utf8: "ok" }] },
      ],
    });
    const r = await fetchTranscript(track, once(new Response(body)).fn);
    expect(r).toEqual({
      kind: "ok",
      segments: [
        { tMs: 0, text: "hi there" },
        { tMs: 10, text: "ok" },
      ],
    });
  });
});
