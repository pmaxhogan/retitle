import { describe, expect, it } from "vitest";

import {
  beginToResponse,
  generateJson,
  pausedJson,
  pendingJson,
  PENDING_RETRY_SEC,
  rateLimitedJson,
} from "../../../src/api/respond.ts";
import type { BeginResult, SupplyBeginResult } from "../../../src/store/types.ts";

const NOW = 1_800_000_000;

async function read(
  res: Response | null,
): Promise<{ status: number; body: unknown; retry: string | null }> {
  if (res === null) throw new Error("expected a response");
  return { status: res.status, body: await res.json(), retry: res.headers.get("retry-after") };
}

describe("generateJson", () => {
  it("answers need with 200", async () => {
    expect(await read(generateJson({ status: "need", retryAfter: NOW + 60 }))).toMatchObject({
      status: 200,
      body: { status: "need", retryAfter: NOW + 60 },
    });
  });

  it("answers ok and none with 200 and pending with 202", async () => {
    expect(await read(generateJson({ status: "ok", title: "T" }))).toMatchObject({
      status: 200,
      body: { status: "ok", title: "T" },
    });
    expect(
      await read(generateJson({ status: "none", reason: "community", retryAfter: NOW + 5 })),
    ).toMatchObject({
      status: 200,
      body: { status: "none", reason: "community", retryAfter: NOW + 5 },
    });
    expect((await read(generateJson({ status: "pending", retryAfter: NOW }))).status).toBe(202);
  });

  it("gives pending an absolute retry time", async () => {
    expect((await read(pendingJson(NOW))).body).toEqual({
      status: "pending",
      retryAfter: NOW + PENDING_RETRY_SEC,
    });
  });
});

describe("error responses", () => {
  it("sets Retry-After as whole seconds, at least one", async () => {
    expect(await read(rateLimitedJson(12.2))).toEqual({
      status: 429,
      body: { error: "rate_limited" },
      retry: "13",
    });
    expect(await read(pausedJson(0))).toEqual({
      status: 503,
      body: { error: "paused" },
      retry: "1",
    });
    expect((await read(pausedJson(300))).retry).toBe("300");
  });
});

describe("beginToResponse", () => {
  const cases: [Exclude<BeginResult | SupplyBeginResult, { kind: "go" }>, number][] = [
    [{ kind: "unauthorized" }, 401],
    [{ kind: "rate_limited", retryAfterSec: 30 }, 429],
    [{ kind: "paused", retryAfterSec: 30 }, 503],
    [{ kind: "forbidden" }, 403],
    [{ kind: "need", retryAfterSec: 60 }, 200],
    [{ kind: "cached", response: { status: "ok", title: "T" } }, 200],
    [{ kind: "inflight", retryAfterSec: 10 }, 202],
  ];
  for (const [result, status] of cases) {
    it(`maps ${result.kind}`, async () => {
      expect((await read(beginToResponse(result, NOW))).status).toBe(status);
    });
  }

  it("carries the retry time on 429 and 503", async () => {
    expect(
      (await read(beginToResponse({ kind: "rate_limited", retryAfterSec: 42 }, NOW))).retry,
    ).toBe("42");
    expect((await read(beginToResponse({ kind: "paused", retryAfterSec: 7 }, NOW))).retry).toBe(
      "7",
    );
  });
});

describe("beginToResponse need and forbidden", () => {
  it("gives need an absolute retry time and forbidden the supply error", async () => {
    expect((await read(beginToResponse({ kind: "need", retryAfterSec: 90 }, NOW))).body).toEqual({
      status: "need",
      retryAfter: NOW + 90,
    });
    expect((await read(beginToResponse({ kind: "forbidden" }, NOW))).body).toEqual({
      error: "supply_not_allowed",
    });
  });
});
