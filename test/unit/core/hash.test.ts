import { describe, expect, it } from "vitest";

import {
  base64Url,
  base64UrlDecode,
  isPrefix,
  isVideoId,
  safeEqual,
  sha256Hex,
  toHex,
  videoKey,
  videoPrefix,
} from "../../../src/util/hash.ts";

describe("hashing", () => {
  it("matches the SHA-256 test vector", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("derives a 32 char key and a 4 char prefix from the same digest", async () => {
    const id = "dQw4w9WgXcQ";
    const full = await sha256Hex(id);
    expect(await videoKey(id)).toBe(full.slice(0, 32));
    expect(await videoPrefix(id)).toBe(full.slice(0, 4));
    expect(full.startsWith(await videoPrefix(id))).toBe(true);
  });

  it("hex encodes both buffers and views", () => {
    expect(toHex(new Uint8Array([0, 15, 255]))).toBe("000fff");
    expect(toHex(new Uint8Array([1, 2]).buffer)).toBe("0102");
  });
});

describe("validation", () => {
  it("accepts 11 character ids of the allowed alphabet only", () => {
    expect(isVideoId("dQw4w9WgXcQ")).toBe(true);
    expect(isVideoId("a-b_c-d_e-f")).toBe(true);
    for (const bad of ["", "short", "dQw4w9WgXcQ1", "dQw4w9WgXc!", "dQw4w9WgXc ", 42, null, {}]) {
      expect(isVideoId(bad)).toBe(false);
    }
  });

  it("accepts 4 lowercase hex characters as a prefix", () => {
    expect(isPrefix("5f3a")).toBe(true);
    for (const bad of ["5F3A", "5f3", "5f3ab", "zzzz", ""]) expect(isPrefix(bad)).toBe(false);
  });
});

describe("base64url", () => {
  it("round trips arbitrary bytes without padding or unsafe characters", () => {
    const bytes = new Uint8Array([251, 255, 254, 0, 1, 62, 63]);
    const text = base64Url(bytes);
    expect(text).not.toMatch(/[+/=]/);
    expect(base64UrlDecode(text)).toEqual(bytes);
  });

  it("rejects text outside the alphabet", () => {
    expect(base64UrlDecode("a+b")).toBeNull();
    expect(base64UrlDecode("a b")).toBeNull();
  });

  it("rejects text that is not valid base64", () => {
    expect(base64UrlDecode("a")).toBeNull();
  });
});

describe("safeEqual", () => {
  it("is true only for identical strings", async () => {
    expect(await safeEqual("secret", "secret")).toBe(true);
    expect(await safeEqual("secret", "secreT")).toBe(false);
    expect(await safeEqual("secret", "secrets")).toBe(false);
    expect(await safeEqual("", "x")).toBe(false);
  });
});
