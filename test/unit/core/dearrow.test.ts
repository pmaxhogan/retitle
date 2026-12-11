import { describe, expect, it } from "vitest";

import { communityTitleState } from "../../../src/dearrow.ts";
import type { FetchFn } from "../../../src/types.ts";
import { sha256Hex } from "../../../src/util/hash.ts";

const ID = "dQw4w9WgXcQ";
const API = "https://dearrow.test";

function fake(response: Response | (() => Promise<Response>)): {
  fetchFn: FetchFn;
  calls: { url: string; init: RequestInit | undefined }[];
} {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn: FetchFn = (url, init) => {
    calls.push({ url, init });
    return typeof response === "function" ? response() : Promise.resolve(response);
  };
  return { fetchFn, calls };
}

const body = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const branding = (title: Record<string, unknown> | null) => ({
  [ID]: { titles: title === null ? [] : [title], thumbnails: [] },
});

describe("communityTitleState", () => {
  it("asks by hash prefix only, with an identifying user agent", async () => {
    const { fetchFn, calls } = fake(new Response("", { status: 404 }));
    await communityTitleState(ID, fetchFn, API);
    const prefix = (await sha256Hex(ID)).slice(0, 4);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API}/api/branding/${prefix}`);
    expect(calls[0]?.url).not.toContain(ID);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["user-agent"]).toBe("retitle (+https://github.com/pmaxhogan/retitle)");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("treats 404 as no community title", async () => {
    expect(
      await communityTitleState(ID, fake(new Response("", { status: 404 })).fetchFn, API),
    ).toBe("no");
  });

  it("is yes for a locked title and for a non-negative vote count", async () => {
    for (const title of [
      { title: "t", votes: -5, locked: true },
      { title: "t", votes: 0 },
      { title: "t", votes: 3, locked: false },
    ]) {
      expect(await communityTitleState(ID, fake(body(branding(title))).fetchFn, API)).toBe("yes");
    }
  });

  it("counts a title flagged as the original: the community decided it stands", async () => {
    const title = { title: "orig", original: true, votes: 2, locked: false };
    expect(await communityTitleState(ID, fake(body(branding(title))).fetchFn, API)).toBe("yes");
  });

  it("is no for a voted-down title, a missing title and other videos under the prefix", async () => {
    expect(
      await communityTitleState(ID, fake(body(branding({ title: "t", votes: -1 }))).fetchFn, API),
    ).toBe("no");
    expect(await communityTitleState(ID, fake(body(branding(null))).fetchFn, API)).toBe("no");
    expect(
      await communityTitleState(
        ID,
        fake(body({ otherVideo1: { titles: [{ title: "t", votes: 9 }] } })).fetchFn,
        API,
      ),
    ).toBe("no");
    expect(await communityTitleState(ID, fake(body({ [ID]: {} })).fetchFn, API)).toBe("no");
    expect(await communityTitleState(ID, fake(body({ [ID]: null })).fetchFn, API)).toBe("no");
    expect(
      await communityTitleState(ID, fake(body({ [ID]: { titles: [null] } })).fetchFn, API),
    ).toBe("no");
    expect(
      await communityTitleState(
        ID,
        fake(body({ [ID]: { titles: [{ title: "t" }] } })).fetchFn,
        API,
      ),
    ).toBe("no");
  });

  it("is unknown for malformed bodies", async () => {
    for (const response of [new Response("not json"), body([]), body(null), body("text")]) {
      expect(await communityTitleState(ID, fake(response).fetchFn, API)).toBe("unknown");
    }
  });

  it("is unknown for other statuses, network errors and timeouts", async () => {
    expect(
      await communityTitleState(ID, fake(new Response("", { status: 503 })).fetchFn, API),
    ).toBe("unknown");
    expect(
      await communityTitleState(ID, fake(new Response("", { status: 429 })).fetchFn, API),
    ).toBe("unknown");
    expect(
      await communityTitleState(ID, fake(() => Promise.reject(new Error("boom"))).fetchFn, API),
    ).toBe("unknown");
    const timeout = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
    expect(await communityTitleState(ID, fake(timeout).fetchFn, API)).toBe("unknown");
  });
});
