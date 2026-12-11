import { createHmac } from "node:crypto";

import { describe, it, expect } from "vitest";

import {
  HUB_URL,
  buildSubscribeRequest,
  channelIdFromTopic,
  channelSecret,
  feedUrl,
  parseVerification,
  subscribe,
  topicUrl,
  verifySignature,
} from "../../../src/precompute/websub.ts";

const CH = "UCabcdefghijklmnopqrstuv";
const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;
const opts = {
  callbackUrl: "https://example.test/websub/UCabcdefghijklmnopqrstuv",
  channelId: CH,
  secret: "s3cret",
  leaseSeconds: 432000,
  mode: "subscribe" as const,
};

describe("urls", () => {
  it("builds topic and feed urls", () => {
    expect(topicUrl(CH)).toBe(`https://www.youtube.com/xml/feeds/videos.xml?channel_id=${CH}`);
    expect(feedUrl(CH)).toBe(`https://www.youtube.com/feeds/videos.xml?channel_id=${CH}`);
    expect(HUB_URL).toBe("https://pubsubhubbub.appspot.com/subscribe");
  });

  it("reads the channel id from both topic forms", () => {
    expect(channelIdFromTopic(topicUrl(CH))).toBe(CH);
    expect(channelIdFromTopic(feedUrl(CH))).toBe(CH);
  });

  it("rejects other hosts, paths, schemes and bad ids", () => {
    expect(
      channelIdFromTopic("https://evil.test/xml/feeds/videos.xml?channel_id=" + CH),
    ).toBeNull();
    expect(
      channelIdFromTopic("http://www.youtube.com/feeds/videos.xml?channel_id=" + CH),
    ).toBeNull();
    expect(channelIdFromTopic("https://www.youtube.com/other?channel_id=" + CH)).toBeNull();
    expect(
      channelIdFromTopic("https://www.youtube.com/feeds/videos.xml?channel_id=nope"),
    ).toBeNull();
    expect(channelIdFromTopic("https://www.youtube.com/feeds/videos.xml")).toBeNull();
    expect(channelIdFromTopic("not a url")).toBeNull();
  });
});

describe("channelSecret", () => {
  it("is the hex HMAC-SHA256 of websub:<id>, distinct per channel and key", async () => {
    const expected = createHmac("sha256", "master").update(`websub:${CH}`).digest("hex");
    expect(await channelSecret("master", CH)).toBe(expected);
    expect(await channelSecret("master", "UC" + "b".repeat(22))).not.toBe(expected);
    expect(await channelSecret("other", CH)).not.toBe(expected);
  });
});

describe("buildSubscribeRequest", () => {
  it("posts the form fields to the hub", () => {
    const { url, init } = buildSubscribeRequest(opts);
    expect(url).toBe(HUB_URL);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/x-www-form-urlencoded" });
    const body = new URLSearchParams(init.body as string);
    expect(Object.fromEntries(body)).toEqual({
      "hub.callback": opts.callbackUrl,
      "hub.topic": topicUrl(CH),
      "hub.mode": "subscribe",
      "hub.verify": "async",
      "hub.secret": "s3cret",
      "hub.lease_seconds": "432000",
    });
  });

  it("supports unsubscribe", () => {
    const body = new URLSearchParams(
      buildSubscribeRequest({ ...opts, mode: "unsubscribe" }).init.body as string,
    );
    expect(body.get("hub.mode")).toBe("unsubscribe");
  });
});

describe("subscribe", () => {
  it("is ok on 202 and 204 and sends a timeout signal", async () => {
    const seen: Array<{ input: string; init?: RequestInit }> = [];
    for (const status of [202, 204]) {
      const fetchFn = (input: string, init?: RequestInit): Promise<Response> => {
        seen.push({ input, init });
        return Promise.resolve(new Response(null, { status }));
      };
      expect(await subscribe(fetchFn, opts)).toEqual({ ok: true, status });
    }
    expect(seen[0]?.input).toBe(HUB_URL);
    expect(seen[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("is not ok on other statuses", async () => {
    const fetchFn = (): Promise<Response> => Promise.resolve(new Response("no", { status: 400 }));
    expect(await subscribe(fetchFn, opts)).toEqual({ ok: false, status: 400 });
    const ok200 = (): Promise<Response> => Promise.resolve(new Response("", { status: 200 }));
    expect((await subscribe(ok200, opts)).ok).toBe(false);
  });

  it("maps network errors to status 0", async () => {
    const fetchFn = (): Promise<Response> => Promise.reject(new Error("boom"));
    expect(await subscribe(fetchFn, opts)).toEqual({ ok: false, status: 0 });
  });
});

describe("parseVerification", () => {
  const base = "https://example.test/websub/x";
  const q = (params: Record<string, string>): URL =>
    new URL(`${base}?${new URLSearchParams(params).toString()}`);

  it("reads a subscribe verification", () => {
    expect(
      parseVerification(
        q({
          "hub.mode": "subscribe",
          "hub.topic": topicUrl(CH),
          "hub.challenge": "abc123",
          "hub.lease_seconds": "432000",
        }),
      ),
    ).toEqual({
      mode: "subscribe",
      topic: topicUrl(CH),
      challenge: "abc123",
      leaseSeconds: 432000,
    });
  });

  it("reads unsubscribe and tolerates a missing or bad lease", () => {
    const common = { "hub.mode": "unsubscribe", "hub.topic": "t", "hub.challenge": "c" };
    expect(parseVerification(q(common))?.leaseSeconds).toBeNull();
    expect(
      parseVerification(q({ ...common, "hub.lease_seconds": "abc" }))?.leaseSeconds,
    ).toBeNull();
    expect(parseVerification(q(common))?.mode).toBe("unsubscribe");
  });

  it("returns null for denied, other modes and missing fields", () => {
    const ok = { "hub.mode": "subscribe", "hub.topic": "t", "hub.challenge": "c" };
    expect(parseVerification(q({ ...ok, "hub.mode": "denied" }))).toBeNull();
    expect(parseVerification(q({ ...ok, "hub.mode": "publish" }))).toBeNull();
    expect(parseVerification(q({ "hub.topic": "t", "hub.challenge": "c" }))).toBeNull();
    expect(parseVerification(q({ "hub.mode": "subscribe", "hub.challenge": "c" }))).toBeNull();
    expect(parseVerification(q({ "hub.mode": "subscribe", "hub.topic": "t" }))).toBeNull();
    expect(parseVerification(new URL(base))).toBeNull();
  });
});

describe("verifySignature", () => {
  const body = "<feed>hello</feed>";
  const sig = (alg: "sha1" | "sha256", key = "s3cret", data = body): string =>
    createHmac(alg, key).update(data).digest("hex");

  it("accepts a good sha1 signature", async () => {
    expect(await verifySignature("s3cret", enc(body), `sha1=${sig("sha1")}`)).toBe(true);
  });

  it("accepts a good sha256 signature, case-insensitive hex", async () => {
    expect(await verifySignature("s3cret", enc(body), `sha256=${sig("sha256")}`)).toBe(true);
    expect(
      await verifySignature("s3cret", enc(body), `sha256=${sig("sha256").toUpperCase()}`),
    ).toBe(true);
  });

  it("rejects wrong secret, tampered body and wrong algorithm", async () => {
    expect(await verifySignature("other", enc(body), `sha1=${sig("sha1")}`)).toBe(false);
    expect(await verifySignature("s3cret", enc(body + "x"), `sha1=${sig("sha1")}`)).toBe(false);
    expect(await verifySignature("s3cret", enc(body), `sha256=${sig("sha1")}`)).toBe(false);
  });

  it("rejects missing or malformed headers", async () => {
    expect(await verifySignature("s3cret", enc(body), null)).toBe(false);
    expect(await verifySignature("s3cret", enc(body), "")).toBe(false);
    expect(await verifySignature("s3cret", enc(body), sig("sha1"))).toBe(false);
    expect(await verifySignature("s3cret", enc(body), "md5=abcd")).toBe(false);
    expect(await verifySignature("s3cret", enc(body), "sha1=zzzz")).toBe(false);
    expect(await verifySignature("s3cret", enc(body), "sha1=")).toBe(false);
  });
});
