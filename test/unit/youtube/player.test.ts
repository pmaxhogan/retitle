import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { FetchFn } from "../../../src/types.ts";
import { fetchPlayer } from "../../../src/youtube/index.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../fixtures/${name}`, import.meta.url).pathname, "utf8");

const ID = "MMzDZi_nZFo";
const json = (body: string | object, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

const BOT = {
  playabilityStatus: {
    status: "LOGIN_REQUIRED",
    reason: "Sign in to confirm you\u2019re not a bot",
  },
};

function sequence(...steps: Array<Response | Error>): {
  fn: FetchFn;
  calls: Array<{ url: string; init?: RequestInit }>;
} {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fn: FetchFn = async (url, init) => {
    calls.push({ url, init });
    const step = steps[calls.length - 1];
    if (!step) throw new Error("unexpected extra request");
    if (step instanceof Error) throw step;
    return step;
  };
  return { fn, calls };
}

describe("dubbed videos", () => {
  const AUTO = "AAAAAAAAAAA";
  interface Dubbed {
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: Array<{ languageCode: string; baseUrl?: string }>;
        audioTracks?: Array<{ audioTrackId?: string }>;
      };
    };
    streamingData?: unknown;
  }
  const dubbed = (): Dubbed => JSON.parse(fixture("player-auto-dubbed.json")) as Dubbed;
  const asrLanguages = async (body: object): Promise<string[]> => {
    const r = await fetchPlayer(AUTO, sequence(json(body)).fn);
    if (r.kind !== "ok") throw new Error(`expected ok, got ${r.kind}`);
    return r.info.captionTracks.filter((t) => t.kind === "asr").map((t) => t.languageCode);
  };

  it("keeps only the auto-generated track of the original audio", async () => {
    expect(await asrLanguages(dubbed())).toEqual(["en"]);
  });

  it("falls back to the streaming formats when the audio track ids do not say", async () => {
    const body = dubbed();
    for (const a of body.captions.playerCaptionsTracklistRenderer.audioTracks ?? []) {
      delete a.audioTrackId;
    }
    expect(await asrLanguages(body)).toEqual(["en"]);
  });

  it("trusts no auto-generated track when the original cannot be told apart", async () => {
    const body = dubbed();
    delete body.captions.playerCaptionsTracklistRenderer.audioTracks;
    delete body.streamingData;
    expect(await asrLanguages(body)).toEqual([]);
  });

  it("drops creator-made tracks in other languages when the original is known", async () => {
    const body = dubbed();
    body.captions.playerCaptionsTracklistRenderer.captionTracks.push(
      { languageCode: "ar", baseUrl: "https://www.youtube.com/api/timedtext?lang=ar" },
      { languageCode: "en-GB", baseUrl: "https://www.youtube.com/api/timedtext?lang=en-GB" },
    );
    const r = await fetchPlayer(AUTO, sequence(json(body)).fn);
    if (r.kind !== "ok") throw new Error(`expected ok, got ${r.kind}`);
    expect(r.info.captionTracks.map((t) => `${t.kind}:${t.languageCode}`)).toEqual([
      "asr:en",
      "manual:en-GB",
    ]);
  });

  it("drops every auto-generated track when none is in the original language", async () => {
    const body = dubbed();
    const r = body.captions.playerCaptionsTracklistRenderer;
    r.captionTracks = r.captionTracks.filter(
      (t: { languageCode: string }) => t.languageCode !== "en",
    );
    expect(await asrLanguages(body)).toEqual([]);
  });
});

describe("fetchPlayer", () => {
  it("parses a playable video from the IOS client", async () => {
    const { fn, calls } = sequence(json(fixture("player-asr-and-manual.json")));
    const r = await fetchPlayer(ID, fn);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.client).toBe("IOS");
    expect(calls).toHaveLength(1);
    expect(r.info).toMatchObject({
      videoId: ID,
      author: "NBC News",
      lengthSeconds: 75,
      viewCount: 910,
      isLive: false,
      isUpcoming: false,
      isLiveContent: false,
      isPrivate: false,
      isCrawlable: true,
      musicVideoType: null,
      keywords: [],
    });
    expect(r.info.captionTracks.map((t) => t.kind)).toEqual(["asr", "manual"]);
    expect(r.info.captionTracks[0]?.languageCode).toBe("en");
  });

  it("sends the documented request", async () => {
    const { fn, calls } = sequence(json(fixture("player-asr-and-manual.json")));
    await fetchPlayer(ID, fn);
    const call = calls[0];
    expect(call?.url).toBe("https://www.youtube.com/youtubei/v1/player?prettyPrint=false");
    expect(call?.init?.method).toBe("POST");
    const headers = call?.init?.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-youtube-client-name"]).toBe("5");
    expect(headers["x-youtube-client-version"]).toBe("21.26.4");
    expect(headers["user-agent"]).toBe(
      "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    );
    expect(call?.init?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(call?.init?.body));
    expect(body).toMatchObject({ videoId: ID, contentCheckOk: true, racyCheckOk: true });
    expect(body.context.client).toMatchObject({
      clientName: "IOS",
      clientVersion: "21.26.4",
      deviceModel: "iPhone16,2",
      hl: "en",
      gl: "US",
    });
  });

  it("falls back to ANDROID after a bot check", async () => {
    const { fn, calls } = sequence(json(BOT), json(fixture("player-asr-only-short.json")));
    const r = await fetchPlayer(ID, fn);
    expect(r.kind === "ok" && r.client).toBe("ANDROID");
    const headers = calls[1]?.init?.headers as Record<string, string>;
    expect(headers["x-youtube-client-name"]).toBe("3");
    expect(headers["user-agent"]).toBe(
      "com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip",
    );
    const body = JSON.parse(String(calls[1]?.init?.body));
    expect(body.context.client).toMatchObject({ clientName: "ANDROID", androidSdkVersion: 30 });
  });

  it("returns bot_check when every client is blocked", async () => {
    const { fn } = sequence(json(BOT), json(BOT));
    expect(await fetchPlayer(ID, fn)).toEqual({ kind: "bot_check" });
  });

  it("returns bot_check when one client is blocked and the other errors", async () => {
    const { fn } = sequence(json(BOT), json("nope", 503));
    expect(await fetchPlayer(ID, fn)).toEqual({ kind: "bot_check" });
    const second = sequence(new Error("boom"), json(BOT));
    expect(await fetchPlayer(ID, second.fn)).toEqual({ kind: "bot_check" });
  });

  it("treats a non-bot LOGIN_REQUIRED as unavailable without trying more clients", async () => {
    const { fn, calls } = sequence(
      json({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Private video" } }),
    );
    expect(await fetchPlayer(ID, fn)).toEqual({
      kind: "unavailable",
      status: "LOGIN_REQUIRED",
      reason: "Private video",
    });
    expect(calls).toHaveLength(1);
  });

  it("reports a missing video as unavailable", async () => {
    const { fn } = sequence(json(fixture("player-nonexistent.json")));
    expect(await fetchPlayer(ID, fn)).toEqual({
      kind: "unavailable",
      status: "ERROR",
      reason: "This video is unavailable",
    });
  });

  it("defaults the reason to an empty string", async () => {
    const { fn } = sequence(json({ playabilityStatus: { status: "UNPLAYABLE" } }));
    expect(await fetchPlayer(ID, fn)).toEqual({
      kind: "unavailable",
      status: "UNPLAYABLE",
      reason: "",
    });
  });

  it("marks an offline live stream with details as upcoming", async () => {
    const { fn } = sequence(
      json({
        playabilityStatus: { status: "LIVE_STREAM_OFFLINE", reason: "Premieres soon" },
        videoDetails: { videoId: ID, lengthSeconds: "0", isUpcoming: true },
      }),
    );
    const r = await fetchPlayer(ID, fn);
    expect(r.kind === "ok" && r.info.isUpcoming).toBe(true);
  });

  it("forces isUpcoming for LIVE_STREAM_OFFLINE even when the flag is absent", async () => {
    const { fn } = sequence(
      json({ playabilityStatus: { status: "LIVE_STREAM_OFFLINE" }, videoDetails: { videoId: ID } }),
    );
    const r = await fetchPlayer(ID, fn);
    expect(r.kind === "ok" && r.info.isUpcoming).toBe(true);
  });

  it("treats LIVE_STREAM_OFFLINE without details as unavailable", async () => {
    const { fn } = sequence(json({ playabilityStatus: { status: "LIVE_STREAM_OFFLINE" } }));
    const r = await fetchPlayer(ID, fn);
    expect(r).toMatchObject({ kind: "unavailable", status: "LIVE_STREAM_OFFLINE" });
  });

  it("reads live-replay, music and caption-less fixtures", async () => {
    const live = await fetchPlayer(ID, sequence(json(fixture("player-live-replay.json"))).fn);
    expect(live.kind === "ok" && live.info.isLiveContent).toBe(true);
    expect(live.kind === "ok" && live.info.isLive).toBe(false);

    const music = await fetchPlayer(ID, sequence(json(fixture("player-music.json"))).fn);
    expect(music.kind === "ok" && music.info.keywords.length).toBeGreaterThan(5);

    const none = await fetchPlayer(ID, sequence(json(fixture("player-no-captions.json"))).fn);
    expect(none.kind === "ok" && none.info.captionTracks).toEqual([]);

    const many = await fetchPlayer(ID, sequence(json(fixture("player-many-tracks-18min.json"))).fn);
    // Original audio is English; the fixture only carries captions in other languages.
    expect(many.kind === "ok" && many.info.captionTracks.length).toBe(0);
  });

  it("reads musicVideoType, null isCrawlable and a missing view count", async () => {
    const { fn } = sequence(
      json({
        playabilityStatus: { status: "OK" },
        videoDetails: { videoId: ID, lengthSeconds: "100", musicVideoType: "MUSIC_VIDEO_TYPE_OMV" },
      }),
    );
    const r = await fetchPlayer(ID, fn);
    expect(r.kind === "ok" && r.info).toMatchObject({
      musicVideoType: "MUSIC_VIDEO_TYPE_OMV",
      isCrawlable: null,
      viewCount: null,
    });
  });

  describe("isShort", () => {
    const read = async (lengthSeconds: number, streamingData?: object) => {
      const { fn } = sequence(
        json({
          playabilityStatus: { status: "OK" },
          videoDetails: { videoId: ID, lengthSeconds: String(lengthSeconds) },
          ...(streamingData ? { streamingData } : {}),
        }),
      );
      const r = await fetchPlayer(ID, fn);
      return r.kind === "ok" ? r.info.isShort : "not ok";
    };
    const audio = { mimeType: "audio/mp4", bitrate: 130000 };

    it("is true for a short video whose largest stream is upright or square", async () => {
      const upright = {
        adaptiveFormats: [audio, { width: 608, height: 1080 }, { width: 2160, height: 3840 }],
      };
      expect(await read(64, upright)).toBe(true);
      expect(await read(64, { adaptiveFormats: [{ width: 1080, height: 1080 }] })).toBe(true);
    });

    it("is false for a short video whose largest stream is wide", async () => {
      const wide = {
        adaptiveFormats: [
          { width: 144, height: 256 },
          { width: 3840, height: 2160 },
        ],
        aspectRatio: 0.5,
      };
      expect(await read(64, wide)).toBe(false);
    });

    it("reads the muxed formats too", async () => {
      expect(await read(64, { formats: [{ width: 360, height: 640 }] })).toBe(true);
    });

    it("falls back to the stated aspect ratio when no stream has a size", async () => {
      const sizeless = [audio, { width: 0, height: 1080 }, { width: "1080", height: null }, 7];
      expect(await read(64, { adaptiveFormats: sizeless, aspectRatio: 0.5625 })).toBe(true);
      expect(await read(64, { adaptiveFormats: "x", aspectRatio: 1.7777 })).toBe(false);
    });

    it("is unknown for a short video when the answer says nothing about its shape", async () => {
      expect(await read(64)).toBeNull();
      expect(await read(64, { adaptiveFormats: [audio], aspectRatio: 0 })).toBeNull();
    });

    it("is false for a longer video, upright or not", async () => {
      expect(await read(600)).toBe(false);
      expect(await read(600, { adaptiveFormats: [{ width: 1080, height: 1920 }] })).toBe(false);
    });
  });

  it("skips malformed caption tracks and non-string keywords", async () => {
    const { fn } = sequence(
      json({
        playabilityStatus: { status: "OK" },
        videoDetails: { videoId: ID, lengthSeconds: "100", keywords: ["a", 3, "b"] },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              { baseUrl: "https://x/a", languageCode: "en", kind: "asr" },
              { baseUrl: "https://x/b", languageCode: "de" },
              { languageCode: "fr" },
              "junk",
            ],
          },
        },
      }),
    );
    const r = await fetchPlayer(ID, fn);
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.info.keywords).toEqual(["a", "b"]);
    expect(r.info.captionTracks.map((t) => [t.languageCode, t.kind])).toEqual([
      ["en", "asr"],
      ["de", "manual"],
    ]);
  });

  it("returns an error naming each client when all fail", async () => {
    const { fn } = sequence(json("x", 500), new Error("timeout"));
    const r = await fetchPlayer(ID, fn);
    expect(r.kind).toBe("error");
    expect(r.kind === "error" && r.message).toContain("IOS: HTTP 500");
    expect(r.kind === "error" && r.message).toContain("ANDROID: timeout");
  });

  it("treats unparseable and shapeless bodies as client errors", async () => {
    const r = await fetchPlayer(ID, sequence(json("<html>"), json("[]")).fn);
    expect(r.kind === "error" && r.message).toContain("unparseable body");
    expect(r.kind === "error" && r.message).toContain("no playabilityStatus");
  });

  it("treats OK without videoDetails as a client error and tries the next", async () => {
    const { fn } = sequence(
      json({ playabilityStatus: { status: "OK" } }),
      json(fixture("player-asr-and-manual.json")),
    );
    const r = await fetchPlayer(ID, fn);
    expect(r.kind === "ok" && r.client).toBe("ANDROID");
  });

  it("recovers from a network error on the first client", async () => {
    const { fn } = sequence(new Error("reset"), json(fixture("player-asr-and-manual.json")));
    const r = await fetchPlayer(ID, fn);
    expect(r.kind === "ok" && r.client).toBe("ANDROID");
  });

  it("stringifies non-Error rejections", async () => {
    const fn: FetchFn = () => Promise.reject("bad");
    const r = await fetchPlayer(ID, fn);
    expect(r.kind === "error" && r.message).toContain("IOS: bad");
  });

  it("rejects an invalid video id without a request", async () => {
    const { fn, calls } = sequence();
    for (const bad of ["", "short", "has space!!", "waytoolongvideoid", "../etc/passwd"]) {
      expect((await fetchPlayer(bad, fn)).kind).toBe("error");
    }
    expect(calls).toHaveLength(0);
  });
});
