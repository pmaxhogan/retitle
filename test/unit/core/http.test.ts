import { describe, expect, it } from "vitest";

import {
  bearerToken,
  errorJson,
  json,
  parseIntVar,
  readBounded,
  readJsonObject,
  readLimited,
  sleep,
} from "../../../src/util/http.ts";

function post(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://x.test/", { method: "POST", body, headers });
}

describe("json helpers", () => {
  it("serialises with a JSON content type and no caching by default", async () => {
    const res = json({ a: 1 }, 201);
    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ a: 1 });
  });

  it("lets a caller override the cache header", () => {
    expect(
      json({}, 200, { "cache-control": "private, max-age=60" }).headers.get("cache-control"),
    ).toBe("private, max-age=60");
  });

  it("wraps an error code", async () => {
    const res = errorJson(429, "rate_limited", { "retry-after": "5" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.json()).toEqual({ error: "rate_limited" });
  });
});

describe("readLimited", () => {
  it("returns the body when it fits", async () => {
    expect(await readLimited(post("hello"), 10)).toBe("hello");
  });

  it("returns an empty string for a request with no body", async () => {
    expect(await readLimited(new Request("https://x.test/"), 10)).toBe("");
  });

  it("refuses a body over the limit, declared or streamed", async () => {
    expect(await readLimited(post("x".repeat(11)), 10)).toBeNull();
    expect(await readLimited(post("x", { "content-length": "999" }), 10)).toBeNull();
  });

  it("joins several chunks", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("ab"));
        controller.enqueue(new TextEncoder().encode("cd"));
        controller.close();
      },
    });
    const request = new Request("https://x.test/", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(await readLimited(request, 10)).toBe("abcd");
  });
});

describe("readJsonObject", () => {
  it("parses an object", async () => {
    expect(await readJsonObject(post('{"a":1}'), 100)).toEqual({ a: 1 });
  });

  it("returns null for non-objects, bad JSON and oversize bodies", async () => {
    expect(await readJsonObject(post("[1]"), 100)).toBeNull();
    expect(await readJsonObject(post("null"), 100)).toBeNull();
    expect(await readJsonObject(post("{nope"), 100)).toBeNull();
    expect(await readJsonObject(post('{"a":"' + "x".repeat(200) + '"}'), 100)).toBeNull();
  });
});

describe("bearerToken", () => {
  const req = (value?: string) =>
    new Request(
      "https://x.test/",
      value === undefined ? {} : { headers: { authorization: value } },
    );

  it("extracts the token", () => {
    expect(bearerToken(req("Bearer abc"))).toBe("abc");
    expect(bearerToken(req("bearer abc "))).toBe("abc");
  });

  it("ignores other schemes and empty values", () => {
    expect(bearerToken(req())).toBeNull();
    expect(bearerToken(req("Basic abc"))).toBeNull();
    expect(bearerToken(req("Bearer "))).toBeNull();
    expect(bearerToken(req("Bearer a b"))).toBeNull();
  });
});

describe("parseIntVar", () => {
  it("parses non-negative integers and falls back otherwise", () => {
    expect(parseIntVar("30", 5)).toBe(30);
    expect(parseIntVar("0", 5)).toBe(0);
    expect(parseIntVar("-1", 5)).toBe(5);
    expect(parseIntVar("abc", 5)).toBe(5);
    expect(parseIntVar(undefined, 5)).toBe(5);
  });
});

describe("sleep", () => {
  it("resolves after the delay", async () => {
    await expect(sleep(1)).resolves.toBeUndefined();
  });
});

describe("readBounded", () => {
  it("tells a too-large body apart from a bad one", async () => {
    expect(await readBounded(post("hello"), 10)).toEqual({ text: "hello" });
    expect(await readBounded(post("x".repeat(11)), 10)).toBe("too_large");
    expect(await readBounded(post("x", { "content-length": "999" }), 10)).toBe("too_large");
    expect(await readBounded(new Request("https://x.test/"), 10)).toEqual({ text: "" });
  });
});
