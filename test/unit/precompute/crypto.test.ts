import { describe, it, expect } from "vitest";

import { open, seal } from "../../../src/precompute/crypto.ts";
import { KEY_B64 } from "./helpers.ts";

describe("seal/open", () => {
  it("round-trips and uses the v1.iv.ciphertext shape", async () => {
    const sealed = await seal(KEY_B64, "refresh-token-value");
    expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain("refresh-token-value");
    expect(await open(KEY_B64, sealed)).toBe("refresh-token-value");
  });

  it("uses a fresh IV each time", async () => {
    expect(await seal(KEY_B64, "x")).not.toBe(await seal(KEY_B64, "x"));
  });

  it("returns null for a wrong key", async () => {
    const sealed = await seal(KEY_B64, "secret");
    expect(await open(Buffer.alloc(32, 9).toString("base64"), sealed)).toBeNull();
  });

  it("returns null when tampered", async () => {
    const sealed = await seal(KEY_B64, "secret");
    const parts = sealed.split(".");
    const flipped = parts[2]!.startsWith("A") ? "B" + parts[2]!.slice(1) : "A" + parts[2]!.slice(1);
    expect(await open(KEY_B64, `v1.${parts[1]}.${flipped}`)).toBeNull();
    expect(await open(KEY_B64, `v1.${parts[1]}.${parts[2]}AA`)).toBeNull();
  });

  it("returns null for malformed input", async () => {
    for (const bad of [
      "",
      "v1",
      "v2.a.b",
      "v1.a.b.c",
      "v1.short.abcd",
      "v1.!!!!!!!!!!!!!!!!.abcd",
    ]) {
      expect(await open(KEY_B64, bad)).toBeNull();
    }
    const sealed = await seal(KEY_B64, "secret");
    expect(await open("not base64 !!", sealed)).toBeNull();
    expect(await open(Buffer.alloc(16).toString("base64"), sealed)).toBeNull();
  });

  it("refuses a key that is not 32 bytes when sealing", async () => {
    await expect(seal(Buffer.alloc(16).toString("base64"), "x")).rejects.toThrow();
  });
});
