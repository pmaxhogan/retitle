import { describe, expect, it } from "vitest";

import {
  DEFAULT_TIMING,
  genLimits,
  isPublicMode,
  makeCtx,
  type Deps,
} from "../../../src/api/context.ts";
import { addressHash } from "../../../src/api/public.ts";
import type { Env } from "../../../src/env.ts";

const env = (vars: Record<string, string>) => vars as unknown as Env;
const deps = (extra: Partial<Deps> = {}) => ({ ...extra }) as Deps;

describe("genLimits", () => {
  it("parses the configured numbers", () => {
    expect(
      genLimits(
        env({
          GEN_PER_TOKEN_PER_MIN: "3",
          GEN_PER_TOKEN_PER_DAY: "4",
          PUBLIC_GEN_PER_ADDRESS_PER_DAY: "5",
          YT_FETCH_PER_MIN: "6",
          DAILY_GEN_BUDGET: "7",
          DAILY_HAIKU_USD_CAP: "1.5",
          SUPPLY_PER_TOKEN_PER_MIN: "8",
          SUPPLY_PER_TOKEN_PER_DAY: "9",
          WANTED_MAX: "10",
        }),
      ),
    ).toEqual({
      genPerMin: 3,
      genPerDay: 4,
      publicGenPerAddressPerDay: 5,
      ytFetchPerMin: 6,
      dailyGenBudget: 7,
      dailyHaikuUsdCap: 1.5,
      supplyPerMin: 8,
      supplyPerDay: 9,
      wantedMax: 10,
    });
  });

  it("falls back to the shipped defaults for missing or bad values", () => {
    expect(genLimits(env({ GEN_PER_TOKEN_PER_MIN: "many" }))).toEqual({
      genPerMin: 30,
      genPerDay: 2000,
      publicGenPerAddressPerDay: 40,
      ytFetchPerMin: 6,
      dailyGenBudget: 3000,
      dailyHaikuUsdCap: 3,
      supplyPerMin: 20,
      supplyPerDay: 1000,
      wantedMax: 5000,
    });
  });
});

describe("genLimits: the Haiku dollar cap", () => {
  it("is 3 unless the variable is a positive decimal", () => {
    expect(genLimits(env({})).dailyHaikuUsdCap).toBe(3);
    for (const bad of ["0", "-1", "lots", "", "2usd", "NaN"]) {
      expect(genLimits(env({ DAILY_HAIKU_USD_CAP: bad })).dailyHaikuUsdCap).toBe(3);
    }
    expect(genLimits(env({ DAILY_HAIKU_USD_CAP: "0.75" })).dailyHaikuUsdCap).toBe(0.75);
    expect(genLimits(env({ DAILY_HAIKU_USD_CAP: "12" })).dailyHaikuUsdCap).toBe(12);
  });
});

describe("isPublicMode", () => {
  it("is on only for the exact string true", () => {
    expect(isPublicMode(env({ PUBLIC_MODE: "true" }))).toBe(true);
    for (const v of ["false", "1", "TRUE", ""])
      expect(isPublicMode(env({ PUBLIC_MODE: v }))).toBe(false);
  });
});

describe("makeCtx", () => {
  const exec = {} as ExecutionContext;
  const request = new Request("https://retitle.test/healthz?a=1");

  it("uses the injected clock in whole seconds and merges timing overrides", () => {
    const c = makeCtx(
      request,
      env({}),
      exec,
      deps({ now: () => 1_800_000_123_999, timing: { generateWaitMs: 5 } }),
    );
    expect(c.now()).toBe(1_800_000_123);
    expect(c.timing).toEqual({ ...DEFAULT_TIMING, generateWaitMs: 5 });
    expect(c.url.pathname).toBe("/healthz");
  });

  it("wraps the global fetch so it keeps its binding", async () => {
    const original = globalThis.fetch;
    let seen = "";
    globalThis.fetch = ((input: string) => {
      seen = input;
      return Promise.resolve(new Response("ok"));
    }) as typeof fetch;
    try {
      const c = makeCtx(request, env({}), exec, deps());
      await c.fetchFn("https://example.test/x");
      expect(seen).toBe("https://example.test/x");
      expect(c.now()).toBeGreaterThan(1_700_000_000);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("prefers an injected fetch", async () => {
    const fetchFn = () => Promise.resolve(new Response("fake"));
    const c = makeCtx(request, env({}), exec, deps({ fetchFn }));
    expect(c.fetchFn).toBe(fetchFn);
  });
});

describe("addressHash", () => {
  const T = Date.UTC(2026, 11, 10, 12) / 1000;

  it("is a 16 hex character digest that does not contain the address", async () => {
    const h = await addressHash("203.0.113.9", T);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(h).not.toContain("203");
  });

  it("is stable within a UTC day and changes on the next", async () => {
    expect(await addressHash("203.0.113.9", T)).toBe(await addressHash("203.0.113.9", T + 3600));
    expect(await addressHash("203.0.113.9", T)).not.toBe(
      await addressHash("203.0.113.9", T + 86400),
    );
    expect(await addressHash("203.0.113.9", T)).not.toBe(await addressHash("203.0.113.10", T));
  });

  it("is null without an address", async () => {
    expect(await addressHash(null, T)).toBeNull();
    expect(await addressHash("", T)).toBeNull();
  });
});
