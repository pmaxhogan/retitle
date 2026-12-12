import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { sha256Hex, videoKey } from "../../src/util/hash.ts";
import type { PipelineOutcome } from "../../src/types.ts";
import {
  beginArgs,
  collidingIds,
  DAY_START,
  dumpStore,
  LIMITS,
  newToken,
  NOW,
  store,
} from "./helpers.ts";

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const MIN = 60;
const HOUR = 3600;
const DAY = 86400;

beforeEach(async () => {
  await reset();
});

const ok = (title = "A Title"): PipelineOutcome => ({
  kind: "ok",
  title,
  language: "en",
  provider: "workers-ai",
  model: "m1",
  track: "asr",
});
const none = (
  reason: "community" | "ineligible" | "no_transcript" | "declined" | "failed",
  retry = 60,
) => ({ kind: "none", reason, detail: "d", retryAfterSec: retry }) satisfies PipelineOutcome;

async function finish(videoId: string, outcome: PipelineOutcome, now = NOW) {
  return store().finish({ videoId, outcome, now, promptVersion: 3 });
}

/** Puts a row in the wanted queue whatever else is known about the video. */
async function forceWanted(videoId: string, notBefore = 0) {
  await runInDurableObject(store(), (_i, state) => {
    state.storage.sql.exec(
      `INSERT OR REPLACE INTO wanted (video_id, origin, not_before, leased_until, attempts, created_at)
       VALUES (?, 'ondemand', ?, 0, 0, ?)`,
      videoId,
      notBefore,
      NOW,
    );
  });
}

/** begin -> finish for a video, as the Worker does. */
async function generate(videoId: string, outcome: PipelineOutcome, now = NOW) {
  const begun = await store().begin(beginArgs(videoId, { now }));
  expect(begun.kind).toBe("go");
  return finish(videoId, outcome, now);
}

describe("tokens", () => {
  it("creates a token once, stores only its hash, and lists it", async () => {
    const made = await store().createToken("phone", NOW);
    expect(made.token).toMatch(/^rt_[A-Za-z0-9_-]{43}$/);
    expect(made.id).toMatch(/^tk_[0-9a-f]{12}$/);
    expect(await store().listTokens()).toEqual([
      { id: made.id, label: "phone", role: "reader", createdAt: NOW, revokedAt: null },
    ]);
    const dump = await dumpStore();
    expect(dump).not.toContain(made.token);
    expect(dump).toContain(await sha256Hex(made.token));
  });

  it("gives every token a different value and id", async () => {
    const a = await store().createToken("a", NOW);
    const b = await store().createToken("b", NOW);
    expect(a.token).not.toBe(b.token);
    expect(a.id).not.toBe(b.id);
  });

  it("trims a long label", async () => {
    await store().createToken("x".repeat(500), NOW);
    expect((await store().listTokens())[0]?.label).toHaveLength(80);
  });

  it("revokes a token, keeps the first revocation time, and reports unknown ids", async () => {
    const made = await store().createToken("a", NOW);
    expect(await store().revokeToken(made.id, NOW + 5)).toBe(true);
    expect(await store().revokeToken(made.id, NOW + 99)).toBe(true);
    expect((await store().listTokens())[0]?.revokedAt).toBe(NOW + 5);
    expect(await store().revokeToken("tk_nope", NOW)).toBe(false);
  });
});

describe("lookup auth", () => {
  const lookup = (tokenHash: string | null, publicMode: boolean, over = {}) =>
    store().lookup({ tokenHash, prefix: "0000", now: NOW, publicMode, readsPerMin: 600, ...over });

  it("needs a known token outside public mode", async () => {
    const t = await newToken();
    expect((await lookup(null, false)).auth).toBe("unauthorized");
    expect((await lookup(await sha256Hex("rt_unknown"), false)).auth).toBe("unauthorized");
    expect((await lookup(t.hash, false)).auth).toBe("ok");
  });

  it("lets public mode in without a token but still refuses an unknown one", async () => {
    const t = await newToken();
    expect((await lookup(null, true)).auth).toBe("ok");
    expect((await lookup(await sha256Hex("rt_unknown"), true)).auth).toBe("unauthorized");
    expect((await lookup(t.hash, true)).auth).toBe("ok");
  });

  it("refuses a revoked token in both modes", async () => {
    const t = await newToken();
    await store().revokeToken(t.id, NOW);
    expect((await lookup(t.hash, false)).auth).toBe("unauthorized");
    expect((await lookup(t.hash, true)).auth).toBe("unauthorized");
  });

  it("limits reads per token per minute and resets the next minute", async () => {
    const t = await newToken();
    const over = { readsPerMin: 3 };
    for (let i = 0; i < 3; i++) expect((await lookup(t.hash, false, over)).auth).toBe("ok");
    expect(await lookup(t.hash, false, over)).toEqual({ auth: "rate_limited", entries: {} });
    expect((await lookup(t.hash, false, { ...over, now: NOW + MIN })).auth).toBe("ok");
  });

  it("does not limit reads for a token that is within its budget, per token", async () => {
    const a = await newToken("a");
    const b = await newToken("b");
    const over = { readsPerMin: 1 };
    expect((await lookup(a.hash, false, over)).auth).toBe("ok");
    expect((await lookup(a.hash, false, over)).auth).toBe("rate_limited");
    expect((await lookup(b.hash, false, over)).auth).toBe("ok");
  });
});

describe("lookup entries", () => {
  it("returns titles and unexpired none rows, not pending or expired ones", async () => {
    const [x, y, prefix] = await collidingIds();
    const z = "zzzzzzzzzzz";
    await generate(x, ok("Title X"));
    await generate(y, none("community", 600));
    // Pending: begun, never finished.
    const pendingPrefix = (await sha256Hex(z)).slice(0, 4);
    await store().begin(beginArgs(z));

    const res = await store().lookup({
      tokenHash: null,
      prefix,
      now: NOW + 10,
      publicMode: true,
      readsPerMin: 1,
    });
    expect(res.auth).toBe("ok");
    expect(res.entries).toEqual({
      [await videoKey(x)]: { title: "Title X" },
      [await videoKey(y)]: { none: true, retryAfter: NOW + 600 },
    });

    // Past the none row's retry time it disappears, so the client may ask again.
    const later = await store().lookup({
      tokenHash: null,
      prefix,
      now: NOW + 601,
      publicMode: true,
      readsPerMin: 1,
    });
    expect(Object.keys(later.entries)).toEqual([await videoKey(x)]);

    const pending = await store().lookup({
      tokenHash: null,
      prefix: pendingPrefix,
      now: NOW,
      publicMode: true,
      readsPerMin: 1,
    });
    expect(pending.entries[await videoKey(z)]).toBeUndefined();
  });

  it("is empty for an unknown prefix", async () => {
    expect(
      (
        await store().lookup({
          tokenHash: null,
          prefix: "ffff",
          now: NOW,
          publicMode: true,
          readsPerMin: 1,
        })
      ).entries,
    ).toEqual({});
  });
});

describe("begin: auth, cache and inflight", () => {
  it("refuses callers without a valid token outside public mode", async () => {
    expect(await store().begin(beginArgs(A, { publicMode: false }))).toEqual({
      kind: "unauthorized",
    });
    expect(
      await store().begin(beginArgs(A, { publicMode: true, tokenHash: await sha256Hex("rt_x") })),
    ).toEqual({ kind: "unauthorized" });
  });

  it("hands the first caller the generation and tells the second it is inflight", async () => {
    expect(await store().begin(beginArgs(A))).toEqual({ kind: "go", canSupply: false });
    expect(await store().begin(beginArgs(A, { now: NOW + 30 }))).toEqual({
      kind: "inflight",
      retryAfterSec: 10,
    });
  });

  it("lets a caller take over a pending row older than a minute", async () => {
    await store().begin(beginArgs(A));
    expect((await store().begin(beginArgs(A, { now: NOW + 59 }))).kind).toBe("inflight");
    expect((await store().begin(beginArgs(A, { now: NOW + 60 }))).kind).toBe("go");
  });

  it("answers from the cache for ok rows and unexpired none rows, at no cost", async () => {
    await generate(A, ok("Cached"));
    await generate(B, none("ineligible", 600));
    const limits = { ...LIMITS, publicGenPerAddressPerDay: 2 };
    for (let i = 0; i < 5; i++) {
      expect(await store().begin(beginArgs(A, { limits, addressHash: "addr" }))).toEqual({
        kind: "cached",
        response: { status: "ok", title: "Cached" },
      });
      expect(
        await store().begin(beginArgs(B, { limits, addressHash: "addr", now: NOW + 1 })),
      ).toEqual({
        kind: "cached",
        response: { status: "none", reason: "ineligible", retryAfter: NOW + 600 },
      });
    }
    // Five cached answers used none of the address's two daily generations.
    expect(
      (await store().begin(beginArgs("ccccccccccc", { limits, addressHash: "addr" }))).kind,
    ).toBe("go");
  });

  it("answers a cached title even to a rate limited caller", async () => {
    const t = await newToken();
    await generate(A, ok());
    const limits = { ...LIMITS, genPerMin: 0 };
    expect((await store().begin(beginArgs(A, { tokenHash: t.hash, limits }))).kind).toBe("cached");
    expect((await store().begin(beginArgs(B, { tokenHash: t.hash, limits }))).kind).toBe(
      "rate_limited",
    );
  });

  it("regenerates once a none row has expired", async () => {
    await generate(A, none("community", 100));
    expect((await store().begin(beginArgs(A, { now: NOW + 99 }))).kind).toBe("cached");
    expect((await store().begin(beginArgs(A, { now: NOW + 100 }))).kind).toBe("go");
  });

  it("peeks at settled rows only", async () => {
    expect(await store().peek(A, NOW)).toBeNull();
    await store().begin(beginArgs(A));
    expect(await store().peek(A, NOW)).toBeNull();
    await finish(A, ok("Done"));
    expect(await store().peek(A, NOW)).toEqual({ status: "ok", title: "Done" });
    await generate(B, none("declined", 100));
    expect(await store().peek(B, NOW + 1)).toEqual({
      status: "none",
      reason: "declined",
      retryAfter: NOW + 100,
    });
    expect(await store().peek(B, NOW + 100)).toBeNull();
  });
});

describe("begin: per-caller limits", () => {
  it("limits a token per minute, with the time to the next minute", async () => {
    const t = await newToken();
    const limits = { ...LIMITS, genPerMin: 2 };
    const go = (id: string, now = NOW) =>
      store().begin(beginArgs(id, { tokenHash: t.hash, limits, now }));
    expect((await go("v0000000001")).kind).toBe("go");
    expect((await go("v0000000002")).kind).toBe("go");
    expect(await go("v0000000003")).toEqual({
      kind: "rate_limited",
      retryAfterSec: MIN - (NOW % MIN),
    });
    expect((await go("v0000000003", NOW + MIN)).kind).toBe("go");
  });

  it("limits a token per day, with the time to the next UTC day", async () => {
    const t = await newToken();
    const limits = { ...LIMITS, genPerDay: 1 };
    const go = (id: string, now = NOW) =>
      store().begin(beginArgs(id, { tokenHash: t.hash, limits, now }));
    expect((await go("v0000000001")).kind).toBe("go");
    expect(await go("v0000000002", NOW + 2 * MIN)).toEqual({
      kind: "rate_limited",
      retryAfterSec: DAY_START + DAY - (NOW + 2 * MIN),
    });
    expect((await go("v0000000002", DAY_START + DAY + 1)).kind).toBe("go");
  });

  it("counts each token separately", async () => {
    const a = await newToken("a");
    const b = await newToken("b");
    const limits = { ...LIMITS, genPerMin: 1 };
    expect((await store().begin(beginArgs(A, { tokenHash: a.hash, limits }))).kind).toBe("go");
    expect((await store().begin(beginArgs(B, { tokenHash: b.hash, limits }))).kind).toBe("go");
    expect(
      (await store().begin(beginArgs("ccccccccccc", { tokenHash: a.hash, limits }))).kind,
    ).toBe("rate_limited");
  });

  it("limits a public caller by address per day, and never a token holder by address", async () => {
    const limits = { ...LIMITS, publicGenPerAddressPerDay: 1 };
    const go = (id: string, addressHash: string | null, over = {}) =>
      store().begin(beginArgs(id, { addressHash, limits, ...over }));
    expect((await go("v0000000001", "addr-one")).kind).toBe("go");
    expect((await go("v0000000002", "addr-one")).kind).toBe("rate_limited");
    expect((await go("v0000000002", "addr-two")).kind).toBe("go");
    // Callers with no address share one bucket.
    expect((await go("v0000000003", null)).kind).toBe("go");
    expect((await go("v0000000004", null)).kind).toBe("rate_limited");
    const t = await newToken();
    expect((await go("v0000000005", "addr-one", { tokenHash: t.hash })).kind).toBe("go");
  });

  it("does not charge a caller whose request was paused or inflight", async () => {
    const t = await newToken();
    const paused = { ...LIMITS, genPerMin: 1, dailyGenBudget: 0, dailyHaikuUsdCap: 3 };
    expect((await store().begin(beginArgs(A, { tokenHash: t.hash, limits: paused }))).kind).toBe(
      "paused",
    );
    const open = { ...LIMITS, genPerMin: 1 };
    expect((await store().begin(beginArgs(A, { tokenHash: t.hash, limits: open }))).kind).toBe(
      "go",
    );
  });

  it("charges a caller whose request was queued, so the queue cannot be flooded", async () => {
    const t = await newToken();
    const limits = { ...LIMITS, genPerMin: 2, ytFetchPerMin: 0 };
    const ask = (id: string) => store().begin(beginArgs(id, { tokenHash: t.hash, limits }));
    expect((await ask("v0000000001")).kind).toBe("need");
    expect((await ask("v0000000002")).kind).toBe("need");
    expect((await ask("v0000000003")).kind).toBe("rate_limited");
    expect((await store().stats(NOW)).wanted.ondemand).toBe(2);
  });
});

describe("begin: global budgets", () => {
  it("pauses when the per-minute YouTube budget is spent, until the next minute", async () => {
    const limits = { ...LIMITS, ytFetchPerMin: 2 };
    expect((await store().begin(beginArgs("v0000000001", { limits }))).kind).toBe("go");
    expect((await store().begin(beginArgs("v0000000002", { limits }))).kind).toBe("go");
    // Pacing is not a block: the video is queued and the caller may supply it.
    expect(await store().begin(beginArgs("v0000000003", { limits }))).toEqual({
      kind: "need",
      retryAfterSec: MIN - (NOW % MIN),
    });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(1);
    expect((await store().begin(beginArgs("v0000000003", { limits, now: NOW + MIN }))).kind).toBe(
      "go",
    );
  });

  it("pauses when the daily budget is spent, until the next UTC day", async () => {
    const limits = { ...LIMITS, dailyGenBudget: 2, dailyHaikuUsdCap: 3 };
    await store().begin(beginArgs("v0000000001", { limits }));
    await store().begin(beginArgs("v0000000002", { limits, now: NOW + 5 * MIN }));
    expect(await store().begin(beginArgs("v0000000003", { limits, now: NOW + 10 * MIN }))).toEqual({
      kind: "paused",
      retryAfterSec: DAY_START + DAY - (NOW + 10 * MIN),
    });
    expect(
      (await store().begin(beginArgs("v0000000003", { limits, now: DAY_START + DAY }))).kind,
    ).toBe("go");
  });

  it("checks per-caller limits before the global budgets", async () => {
    const t = await newToken();
    const limits = { ...LIMITS, genPerMin: 0, ytFetchPerMin: 0 };
    expect((await store().begin(beginArgs(A, { tokenHash: t.hash, limits }))).kind).toBe(
      "rate_limited",
    );
  });
});

describe("finish", () => {
  it("stores a title with the model details and the prompt version", async () => {
    await generate(A, ok("Stored"));
    const row = await runInDurableObject(store(), (_i, state) =>
      state.storage.sql.exec("SELECT * FROM titles WHERE video_id = ?", A).one(),
    );
    expect(row).toMatchObject({
      status: "ok",
      title: "Stored",
      language: "en",
      provider: "workers-ai",
      model: "m1",
      track: "asr",
      prompt_version: 3,
      attempts: 1,
      key: await videoKey(A),
      prefix: (await videoKey(A)).slice(0, 4),
      retry_after: null,
    });
    expect(await finish(A, ok("Stored"))).toEqual({ status: "ok", title: "Stored" });
  });

  it("stores a none verdict with the larger of the outcome's and the ladder's wait", async () => {
    const res = await generate(A, none("community", 3 * HOUR));
    expect(res).toEqual({ status: "none", reason: "community", retryAfter: NOW + 3 * HOUR });
    // community does not climb the ladder, so a short request wait is kept as is.
    expect((await generate(B, none("declined", 30))).status).toBe("none");
    expect(await store().peek(B, NOW + 29)).toMatchObject({ status: "none", retryAfter: NOW + 30 });
  });

  it("climbs 15 min, 1 h, 6 h, 24 h, 7 d for a video that keeps failing", async () => {
    const waits: number[] = [];
    let now = NOW;
    for (let attempt = 1; attempt <= 6; attempt++) {
      const begun = await store().begin(beginArgs(A, { now }));
      expect(begun.kind).toBe("go");
      const res = await store().finish({
        videoId: A,
        outcome: none("no_transcript", 60),
        now,
        promptVersion: 1,
      });
      if (res.status !== "none") throw new Error("expected none");
      waits.push(res.retryAfter - now);
      now = res.retryAfter;
    }
    expect(waits).toEqual([15 * MIN, HOUR, 6 * HOUR, DAY, 7 * DAY, 7 * DAY]);
  });

  it("climbs the same way for failed, and honours a longer outcome wait", async () => {
    let now = NOW;
    await store().begin(beginArgs(A, { now }));
    expect(
      await store().finish({ videoId: A, outcome: none("failed", 5 * MIN), now, promptVersion: 1 }),
    ).toMatchObject({ retryAfter: now + 15 * MIN });
    now += 15 * MIN;
    await store().begin(beginArgs(A, { now }));
    expect(
      await store().finish({ videoId: A, outcome: none("failed", 2 * DAY), now, promptVersion: 1 }),
    ).toMatchObject({ retryAfter: now + 2 * DAY });
  });

  it("turns an error into a failed verdict that starts at 5 minutes", async () => {
    const long = "e".repeat(500);
    const first = await generate(A, { kind: "error", message: long });
    expect(first).toEqual({ status: "none", reason: "failed", retryAfter: NOW + 5 * MIN });
    const detail = await runInDurableObject(
      store(),
      (_i, state) =>
        state.storage.sql
          .exec<{ detail: string }>("SELECT detail FROM titles WHERE video_id = ?", A)
          .one().detail,
    );
    expect(detail).toHaveLength(200);

    const later = NOW + 5 * MIN;
    await store().begin(beginArgs(A, { now: later }));
    expect(
      await store().finish({
        videoId: A,
        outcome: { kind: "error", message: "again" },
        now: later,
        promptVersion: 1,
      }),
    ).toMatchObject({ retryAfter: later + 15 * MIN });
  });

  it("finishes a video that has no row yet", async () => {
    expect(await finish(A, ok("No begin"))).toMatchObject({ status: "ok" });
    expect(await finish("zzzzzzzzzzz", none("community", 100))).toMatchObject({
      status: "none",
      reason: "community",
    });
  });

  it("replaces an older title when a video is regenerated after a purge", async () => {
    await generate(A, ok("First"));
    expect(await store().purge(A)).toBe(true);
    await generate(A, ok("Second"));
    expect(await store().peek(A, NOW)).toEqual({ status: "ok", title: "Second" });
  });
});

describe("circuit breaker", () => {
  it("opens for 10 minutes on a block, queues the video, and tells everyone to supply", async () => {
    await store().begin(beginArgs(A));
    const res = await finish(A, { kind: "blocked" });
    expect(res).toEqual({ status: "need", retryAfter: NOW + 5 * MIN });
    expect((await store().stats(NOW)).breaker).toEqual({
      open: true,
      until: NOW + 10 * MIN,
      consecutive: 1,
    });
    // No title row (the pending one is gone); only the queue knows the video.
    expect((await store().stats(NOW)).titles.pending).toBe(0);
    expect((await store().stats(NOW)).wanted.ondemand).toBe(1);

    expect(await store().begin(beginArgs(B, { now: NOW + 60 }))).toEqual({
      kind: "need",
      retryAfterSec: 5 * MIN,
    });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(2);
    // The breaker closes by itself: the next caller is the probe.
    expect((await store().begin(beginArgs(B, { now: NOW + 10 * MIN }))).kind).toBe("go");
  });

  it("tells a caller how long is left, clamped to 30 seconds to 5 minutes", async () => {
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    const left = (now: number) => store().begin(beginArgs(B, { now }));
    expect(await left(NOW + 9 * MIN + 50)).toEqual({ kind: "need", retryAfterSec: 30 });
    expect(await left(NOW + 9 * MIN)).toEqual({ kind: "need", retryAfterSec: 60 });
  });

  it("keeps a daily-budget pause as paused even while the breaker is open", async () => {
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    const limits = { ...LIMITS, dailyGenBudget: 1, dailyHaikuUsdCap: 3 };
    expect((await store().begin(beginArgs(B, { limits, now: NOW + 1 }))).kind).toBe("paused");
  });

  it("doubles on each consecutive block from 10 minutes to 6 hours", async () => {
    let now = NOW;
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      expect((await store().begin(beginArgs(A, { now }))).kind).toBe("go");
      const res = await store().finish({
        videoId: A,
        outcome: { kind: "blocked" },
        now,
        promptVersion: 1,
      });
      expect(res.status).toBe("need");
      const { until } = (await store().stats(now)).breaker;
      waits.push(until - now);
      now = until;
    }
    expect(waits).toEqual([10, 20, 40, 80, 160, 320, 360, 360].map((m) => m * MIN));
  });

  it("restarts at 10 minutes after a read that YouTube answered", async () => {
    let now = NOW;
    for (let i = 0; i < 3; i++) {
      await store().begin(beginArgs(A, { now }));
      await finish(A, { kind: "blocked" }, now);
      now = (await store().stats(now)).breaker.until;
    }
    expect((await store().stats(now)).breaker.consecutive).toBe(3);

    // A title built from a supplier's data says nothing about whether YouTube lets us in.
    await store().begin(beginArgs(B, { now }));
    await store().finish({ videoId: B, outcome: ok(), now, promptVersion: 1, source: "supplied" });
    expect((await store().stats(now)).breaker.consecutive).toBe(3);

    // Any verdict after an answered player request does, even a "no transcript".
    await store().begin(beginArgs(A, { now }));
    await store().finish({
      videoId: A,
      outcome: none("no_transcript"),
      now,
      promptVersion: 1,
      playerOk: true,
    });
    expect((await store().stats(now)).breaker.consecutive).toBe(0);
    await store().begin(beginArgs(A, { now: now + 1 }));
    expect(await finish(A, { kind: "blocked" }, now + 1)).toEqual({
      status: "need",
      retryAfter: now + 1 + 5 * MIN,
    });
    expect((await store().stats(now + 1)).breaker.until).toBe(now + 1 + 10 * MIN);
  });

  it("serves cached answers while open", async () => {
    await generate(A, ok("Still here"));
    await store().begin(beginArgs(B));
    await finish(B, { kind: "blocked" });
    expect((await store().begin(beginArgs(A, { now: NOW + 1 }))).kind).toBe("cached");
  });
});

describe("stats, purge", () => {
  it("counts titles by status and reason, tokens, the breaker and today's traffic", async () => {
    const t = await newToken("one");
    const t2 = await newToken("two");
    await store().revokeToken(t2.id, NOW);
    await generate("v0000000001", ok());
    await generate("v0000000002", none("community"));
    await generate("v0000000003", none("community"));
    await generate("v0000000004", none("no_transcript"));
    await store().begin(beginArgs("v0000000005"));
    await store().lookup({
      tokenHash: t.hash,
      prefix: "abcd",
      now: NOW,
      publicMode: false,
      readsPerMin: 9,
    });
    await store().lookup({
      tokenHash: null,
      prefix: "abcd",
      now: NOW,
      publicMode: true,
      readsPerMin: 9,
    });

    expect(await store().stats(NOW)).toEqual({
      titles: {
        ok: 1,
        none: { community: 2, no_transcript: 1 },
        pending: 1,
        source: { server: 1, supplied: 0 },
      },
      wanted: { admin: 0, ondemand: 0, push: 0, feed: 0, leased: 0 },
      tokens: { active: 1, revoked: 1 },
      breaker: { open: false, until: 0, consecutive: 0 },
      today: { generations: 5, haikuUsd: 0, reads: 2, supplied: { supplier: 0, fetcher: 0 } },
      yesterday: { generations: 0, haikuUsd: 0, reads: 0, supplied: { supplier: 0, fetcher: 0 } },
      precompute: {
        channels: { manual: 0, api: 0 },
        hubLive: 0,
        gone: 0,
        googleTokens: 0,
        googleFailing: 0,
        googleOldestOkAt: 0,
        queuedToday: 0,
      },
    });
    // Another day starts from zero.
    const nextDay = await store().stats(NOW + DAY);
    expect(nextDay.today).toEqual({
      generations: 0,
      haikuUsd: 0,
      reads: 0,
      supplied: { supplier: 0, fetcher: 0 },
    });
    expect(nextDay.yesterday).toEqual({
      generations: 5,
      haikuUsd: 0,
      reads: 2,
      supplied: { supplier: 0, fetcher: 0 },
    });
  });

  it("reports an open breaker", async () => {
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    expect((await store().stats(NOW)).breaker).toEqual({
      open: true,
      until: NOW + 10 * MIN,
      consecutive: 1,
    });
    expect((await store().stats(NOW + 10 * MIN)).breaker.open).toBe(false);
  });

  it("purges one video and says whether it existed", async () => {
    await generate(A, ok());
    expect(await store().purge(A)).toBe(true);
    expect(await store().purge(A)).toBe(false);
    expect(await store().peek(A, NOW)).toBeNull();
  });
});

describe("housekeeping and privacy", () => {
  it("drops counter windows older than two days", async () => {
    await store().begin(beginArgs(A));
    const windows = () =>
      runInDurableObject(store(), (_i, state) =>
        state.storage.sql
          .exec<{ win: number }>("SELECT win FROM counters")
          .toArray()
          .map((r) => r.win),
      );
    const before = await windows();
    expect(before).toHaveLength(3);
    expect(Math.min(...before)).toBeLessThan(NOW);

    // Three days on, the first day's windows are pruned and only the new ones remain.
    await store().begin(beginArgs(B, { now: NOW + 3 * DAY }));
    const after = await windows();
    expect(after).toHaveLength(3);
    expect(Math.min(...after)).toBeGreaterThanOrEqual(NOW + 3 * DAY - 2 * DAY);
  });

  it("never keeps a token, address or token hash next to a video id", async () => {
    const t = await newToken();
    await store().begin(beginArgs(A, { tokenHash: t.hash }));
    await finish(A, ok("T"));
    await store().begin(beginArgs(B, { addressHash: "0123456789abcdef" }));
    await finish(B, none("community"));

    const columns = await runInDurableObject(store(), (_i, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('titles')")
        .toArray()
        .map((r) => r.name),
    );
    expect(columns).not.toContain("token_id");
    expect(columns.join(",")).not.toMatch(/token|address|ip/);

    const counters = await runInDurableObject(store(), (_i, state) =>
      JSON.stringify(state.storage.sql.exec("SELECT * FROM counters").toArray()),
    );
    for (const secret of [A, B, await videoKey(A), await videoKey(B), t.token, t.hash]) {
      expect(counters).not.toContain(secret);
    }
    const kv = await runInDurableObject(store(), (_i, state) =>
      JSON.stringify(state.storage.sql.exec("SELECT * FROM kv").toArray()),
    );
    expect(kv).not.toContain(A);
  });
});

// ------------------------------------------------------------ roles, supply, queue

const waiting = (n: number) =>
  Array.from({ length: n }, (_, i) => `w${String(i).padStart(10, "0")}`);

describe("token roles", () => {
  it("defaults to reader, lists the role and changes it", async () => {
    const a = await store().createToken("a", NOW);
    await store().createToken("b", NOW, "supplier");
    await store().createToken("c", NOW, "fetcher");
    expect((await store().listTokens()).map((t) => t.role).sort()).toEqual([
      "fetcher",
      "reader",
      "supplier",
    ]);
    expect(await store().setTokenRole(a.id, "supplier")).toBe(true);
    expect(await store().setTokenRole("tk_unknown", "supplier")).toBe(false);
    expect((await store().listTokens()).filter((t) => t.role === "supplier")).toHaveLength(2);
  });

  it("lets every role look up and generate", async () => {
    for (const role of ["reader", "supplier", "fetcher"] as const) {
      const t = await newToken(role, role);
      const looked = await store().lookup({
        tokenHash: t.hash,
        prefix: "abcd",
        now: NOW,
        publicMode: false,
        readsPerMin: 5,
      });
      expect(looked.auth).toBe("ok");
      expect(
        (
          await store().begin(
            beginArgs(`${role}-video`.padEnd(11, "x").slice(0, 11), {
              tokenHash: t.hash,
              publicMode: false,
            }),
          )
        ).kind,
      ).toBe("go");
    }
  });
});

describe("beginSupply", () => {
  const supplyArgs = (videoId: string, over: Record<string, unknown> = {}) => ({
    tokenHash: null as string | null,
    videoId,
    now: NOW,
    publicMode: false,
    limits: LIMITS,
    ...over,
  });

  it("lets suppliers and fetchers in for a wanted video and claims it", async () => {
    for (const [i, role] of (["supplier", "fetcher"] as const).entries()) {
      const t = await newToken(role, role);
      const id = `s000000000${i}`;
      await forceWanted(id);
      expect(await store().beginSupply(supplyArgs(id, { tokenHash: t.hash }))).toEqual({
        kind: "go",
        role,
      });
    }
    expect((await store().stats(NOW)).titles.pending).toBe(2);
  });

  it("is plain for a video the server is not waiting for, and claims nothing", async () => {
    const t = await newToken();
    expect(await store().beginSupply(supplyArgs(A, { tokenHash: t.hash }))).toEqual({
      kind: "plain",
    });
    await generate(B, ok("Done"));
    expect(await store().beginSupply(supplyArgs(B, { tokenHash: t.hash }))).toEqual({
      kind: "plain",
    });
    const stats = await store().stats(NOW);
    expect(stats.titles.pending).toBe(0);
    expect(stats.today.generations).toBe(1);
  });

  it("refuses readers, public callers without a token, and unknown tokens", async () => {
    await forceWanted(A);
    const reader = await newToken("r", "reader");
    expect(await store().beginSupply(supplyArgs(A, { tokenHash: reader.hash }))).toEqual({
      kind: "forbidden",
    });
    expect(await store().beginSupply(supplyArgs(A, { publicMode: true }))).toEqual({
      kind: "forbidden",
    });
    const stranger = await sha256Hex("rt_unknown");
    expect(await store().beginSupply(supplyArgs(A, { tokenHash: stranger }))).toEqual({
      kind: "unauthorized",
    });
    expect(await store().beginSupply(supplyArgs(A))).toEqual({ kind: "unauthorized" });
    const revoked = await newToken("x", "supplier");
    await store().revokeToken(revoked.id, NOW);
    expect(await store().beginSupply(supplyArgs(A, { tokenHash: revoked.hash }))).toEqual({
      kind: "unauthorized",
    });
    expect((await store().stats(NOW)).titles.pending).toBe(0);
    // The role decides before the queue does: a reader is refused for any video.
    expect(await store().beginSupply(supplyArgs(B, { tokenHash: reader.hash }))).toEqual({
      kind: "forbidden",
    });
  });

  it("answers from the cache and from an in-flight generation", async () => {
    const t = await newToken();
    await generate(A, ok("Done"));
    await forceWanted(A);
    expect(await store().beginSupply(supplyArgs(A, { tokenHash: t.hash }))).toEqual({
      kind: "cached",
      response: { status: "ok", title: "Done" },
    });
    await forceWanted(B);
    await store().begin(beginArgs(B));
    expect(await store().beginSupply(supplyArgs(B, { tokenHash: t.hash, now: NOW + 5 }))).toEqual({
      kind: "inflight",
      retryAfterSec: 10,
    });
    expect(
      (await store().beginSupply(supplyArgs(B, { tokenHash: t.hash, now: NOW + 60 }))).kind,
    ).toBe("go");
  });

  it("limits a token per minute and per day, separately from generation limits", async () => {
    const t = await newToken();
    const ids = ["s0000000001", "s0000000002", "s0000000003", "s0000000004"];
    for (const id of ids) await forceWanted(id);
    const perMin = { ...LIMITS, supplyPerMin: 1 };
    const go = (id: string, limits = LIMITS, now = NOW) =>
      store().beginSupply(supplyArgs(id, { tokenHash: t.hash, limits, now }));
    expect((await go("s0000000001", perMin)).kind).toBe("go");
    expect(await go("s0000000002", perMin)).toEqual({
      kind: "rate_limited",
      retryAfterSec: MIN - (NOW % MIN),
    });
    expect((await go("s0000000002", perMin, NOW + MIN)).kind).toBe("go");

    const perDay = { ...LIMITS, supplyPerDay: 2 };
    expect((await go("s0000000003", perDay, NOW + 2 * MIN)).kind).toBe("rate_limited");
    // Generation limits do not apply to supplies, and supplies do not use them up.
    const noGen = { ...LIMITS, genPerMin: 0, genPerDay: 0 };
    expect((await go("s0000000004", noGen, NOW + 3 * MIN)).kind).toBe("go");
  });

  it("ignores the breaker and the YouTube pacing, but not the daily budget", async () => {
    const t = await newToken();
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    await forceWanted(B);
    const paced = { ...LIMITS, ytFetchPerMin: 0 };
    expect(
      (await store().beginSupply(supplyArgs(B, { tokenHash: t.hash, limits: paced, now: NOW + 1 })))
        .kind,
    ).toBe("go");
    await forceWanted("s0000000009");
    const spent = { ...LIMITS, dailyGenBudget: 0, dailyHaikuUsdCap: 3 };
    expect(
      await store().beginSupply(
        supplyArgs("s0000000009", { tokenHash: t.hash, limits: spent, now: NOW + 1 }),
      ),
    ).toEqual({ kind: "paused", retryAfterSec: DAY_START + DAY - (NOW + 1) });
  });

  it("counts toward the day's generations but not the YouTube minute", async () => {
    const t = await newToken();
    await forceWanted(A);
    await store().beginSupply(supplyArgs(A, { tokenHash: t.hash }));
    expect((await store().stats(NOW)).today.generations).toBe(1);
    const yt = await runInDurableObject(store(), (_i, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS n FROM counters WHERE key = 'g:yt:min'").one(),
    );
    expect(yt["n"]).toBe(0);
  });

  it("records where a finished title came from", async () => {
    const t = await newToken();
    await forceWanted(A);
    await store().beginSupply(supplyArgs(A, { tokenHash: t.hash }));
    await store().finish({
      videoId: A,
      outcome: ok("Supplied"),
      now: NOW,
      promptVersion: 1,
      source: "supplied",
    });
    await generate(B, ok("Server"));
    expect((await store().stats(NOW)).titles.source).toEqual({ server: 1, supplied: 1 });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(0);
  });
});

describe("a supplier's word that a video is gone", () => {
  const unavailable = {
    kind: "none",
    reason: "ineligible",
    detail: "unavailable",
    retryAfterSec: 7 * DAY,
  } as const;
  const supplyArgs = (videoId: string, tokenHash: string, now = NOW) => ({
    tokenHash,
    videoId,
    now,
    publicMode: false,
    limits: LIMITS,
  });

  it("stands for an hour and keeps the video queued, due at once", async () => {
    const supplier = await newToken("s", "supplier");
    await forceWanted(A, NOW + 500);
    await store().beginSupply(supplyArgs(A, supplier.hash));
    expect(
      await store().finish({
        videoId: A,
        outcome: unavailable,
        now: NOW,
        promptVersion: 1,
        source: "supplied",
        unconfirmed: true,
      }),
    ).toEqual({ status: "none", reason: "ineligible", retryAfter: NOW + HOUR });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(1);
    expect(await store().peek(A, NOW)).toMatchObject({ reason: "ineligible" });
    // Due at once for a fetcher or the server, even though it was held back before.
    const fetcher = await newToken("f", "fetcher");
    expect(
      (await store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now: NOW })).videos,
    ).toEqual([A]);
  });

  it("is not final for anyone else: a supplier gets the cached hint, a fetcher can replace it", async () => {
    const supplier = await newToken("s", "supplier");
    const fetcher = await newToken("f", "fetcher");
    await forceWanted(A);
    await store().beginSupply(supplyArgs(A, supplier.hash));
    await store().finish({
      videoId: A,
      outcome: unavailable,
      now: NOW,
      promptVersion: 1,
      unconfirmed: true,
    });
    expect((await store().beginSupply(supplyArgs(A, supplier.hash, NOW + 1))).kind).toBe("cached");
    expect(await store().beginSupply(supplyArgs(A, fetcher.hash, NOW + 1))).toEqual({
      kind: "go",
      role: "fetcher",
    });
    // The fetcher's own report is final and clears the queue.
    await store().finish({ videoId: A, outcome: unavailable, now: NOW + 1, promptVersion: 1 });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(0);
    expect(await store().peek(A, NOW + 1)).toEqual({
      status: "none",
      reason: "ineligible",
      retryAfter: NOW + 1 + 7 * DAY,
    });
  });

  it("is read again by the server's own tick, not dropped as cached", async () => {
    const supplier = await newToken("s", "supplier");
    await forceWanted(A);
    await store().beginSupply(supplyArgs(A, supplier.hash));
    await store().finish({
      videoId: A,
      outcome: unavailable,
      now: NOW,
      promptVersion: 1,
      unconfirmed: true,
    });
    expect(
      await store().serverBatch(NOW + 1, 2, {
        ytFetchPerMin: 100,
        dailyGenBudget: 1000,
        dailyHaikuUsdCap: 3,
      }),
    ).toEqual([A]);
  });

  it("covers a supplier that found no caption track, who is told to look again soon", async () => {
    const supplier = await newToken("s", "supplier");
    const fetcher = await newToken("f", "fetcher");
    await forceWanted(A);
    await store().beginSupply(supplyArgs(A, supplier.hash));
    expect(
      await store().finish({
        videoId: A,
        outcome: { kind: "none", reason: "no_transcript", detail: "no_track", retryAfterSec: 900 },
        now: NOW,
        promptVersion: 1,
        source: "supplied",
        unconfirmed: true,
      }),
    ).toEqual({ status: "pending", retryAfter: NOW + 120 });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(1);
    expect(await store().peek(A, NOW)).toEqual({
      status: "none",
      reason: "no_transcript",
      retryAfter: NOW + HOUR,
    });
    expect((await store().beginSupply(supplyArgs(A, supplier.hash, NOW + 1))).kind).toBe("cached");
    expect(await store().beginSupply(supplyArgs(A, fetcher.hash, NOW + 1))).toEqual({
      kind: "go",
      role: "fetcher",
    });
  });

  it("does not cover an empty track: that is stored as usual", async () => {
    await forceWanted(A);
    await store().begin(beginArgs(A));
    await store().finish({
      videoId: A,
      outcome: { kind: "none", reason: "no_transcript", detail: "empty_track", retryAfterSec: 900 },
      now: NOW,
      promptVersion: 1,
      unconfirmed: true,
    });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(0);
    expect(await store().peek(A, NOW)).toMatchObject({ reason: "no_transcript" });
  });

  it("only applies to a gone video: other verdicts are stored as usual", async () => {
    await forceWanted(A);
    await store().begin(beginArgs(A));
    await store().finish({
      videoId: A,
      outcome: none("community", 100),
      now: NOW,
      promptVersion: 1,
      unconfirmed: true,
    });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(0);
    expect(await store().peek(A, NOW)).toMatchObject({ reason: "community" });
  });
});

describe("wanted queue: enqueue", () => {
  const enqueue = (ids: string[], origin: "ondemand" | "push" | "feed" = "feed", over = {}) =>
    store().enqueueWanted(ids, origin, 0, NOW, (over as { max?: number }).max);

  it("adds videos once and counts by origin", async () => {
    expect(await enqueue(waiting(3), "feed")).toBe(3);
    expect(await enqueue(waiting(3), "feed")).toBe(0);
    await enqueue(["p0000000001"], "push");
    await enqueue(["o0000000001"], "ondemand");
    expect((await store().stats(NOW)).wanted).toEqual({
      admin: 0,
      ondemand: 1,
      push: 1,
      feed: 3,
      leased: 0,
    });
  });

  it("skips videos that already have an answer or are being generated", async () => {
    await generate(A, ok());
    await generate(B, none("community", 600));
    await store().begin(beginArgs("ccccccccccc"));
    expect(await enqueue([A, B, "ccccccccccc"])).toBe(0);
    // An expired none row is queued again; so is a pending row older than a minute.
    expect(await store().enqueueWanted([B], "feed", 0, NOW + 601)).toBe(1);
    expect(await store().enqueueWanted(["ccccccccccc"], "feed", 0, NOW + 61)).toBe(1);
  });

  it("holds videos back until their not-before time", async () => {
    await store().enqueueWanted(["n0000000001"], "feed", NOW + 100, NOW);
    const fetcher = await newToken("f", "fetcher");
    const lease = (now: number) => store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now });
    expect((await lease(NOW)).videos).toEqual([]);
    expect((await lease(NOW + 100)).videos).toEqual(["n0000000001"]);
  });

  it("evicts the oldest push or feed video for an on-demand one when full", async () => {
    await store().enqueueWanted(["f0000000001"], "feed", 0, NOW, 3);
    await store().enqueueWanted(["p0000000001"], "push", 0, NOW + 1, 3);
    await store().enqueueWanted(["o0000000001"], "ondemand", 0, NOW + 2, 3);
    expect(await store().enqueueWanted(["o0000000002"], "ondemand", 0, NOW + 3, 3)).toBe(1);
    const fetcher = await newToken("f", "fetcher");
    const { videos } = await store().leaseWanted({
      tokenHash: fetcher.hash,
      limit: 20,
      now: NOW + 4,
    });
    expect(videos.sort()).toEqual(["o0000000001", "o0000000002", "p0000000001"]);
  });

  it("drops push and feed videos when full, and on-demand ones when only on-demand fill it", async () => {
    await store().enqueueWanted(["o0000000001", "o0000000002"], "ondemand", 0, NOW, 2);
    expect(await store().enqueueWanted(["f0000000001"], "feed", 0, NOW, 2)).toBe(0);
    expect(await store().enqueueWanted(["p0000000001"], "push", 0, NOW, 2)).toBe(0);
    expect(await store().enqueueWanted(["o0000000003"], "ondemand", 0, NOW, 2)).toBe(0);
    expect((await store().stats(NOW)).wanted.ondemand).toBe(2);
  });

  it("queues a video when begin finds the breaker open, never twice", async () => {
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    await store().begin(beginArgs(B, { now: NOW + 1 }));
    await store().begin(beginArgs(B, { now: NOW + 2 }));
    expect((await store().stats(NOW)).wanted.ondemand).toBe(2);
  });

  it("gives a caller that can supply a two minute head start, and others none", async () => {
    const reader = await newToken("r", "reader");
    const supplier = await newToken("s", "supplier");
    const fetcher = await newToken("f", "fetcher");
    await store().begin(beginArgs("w0000000000"));
    await finish("w0000000000", { kind: "blocked" });
    const due = () =>
      runInDurableObject(store(), (_i, state) =>
        Object.fromEntries(
          state.storage.sql
            .exec<{ video_id: string; not_before: number }>(
              "SELECT video_id, not_before FROM wanted",
            )
            .toArray()
            .map((r) => [r.video_id, r.not_before - NOW]),
        ),
      );
    // The blocked caller above was public (no token): no head start.
    await store().begin(beginArgs("w0000000001", { publicMode: false, tokenHash: reader.hash }));
    await store().begin(beginArgs("w0000000002", { publicMode: false, tokenHash: supplier.hash }));
    await store().begin(beginArgs("w0000000003", { publicMode: false, tokenHash: fetcher.hash }));
    expect(await due()).toEqual({
      w0000000000: 0,
      w0000000001: 0,
      w0000000002: 120,
      w0000000003: 120,
    });
  });

  it("gives the same head start when a block queues the video, if the caller can supply", async () => {
    await store().begin(beginArgs(A));
    await store().finish({
      videoId: A,
      outcome: { kind: "blocked" },
      now: NOW,
      promptVersion: 1,
      canSupply: true,
    });
    const fetcher = await newToken("f", "fetcher");
    const lease = (now: number) => store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now });
    expect((await lease(NOW + 119)).videos).toEqual([]);
    expect((await lease(NOW + 120)).videos).toEqual([A]);
  });

  it("honours the queue cap passed through begin and finish", async () => {
    const limits = { ...LIMITS, wantedMax: 1 };
    await store().begin(beginArgs(A));
    await store().finish({
      videoId: A,
      outcome: { kind: "blocked" },
      now: NOW,
      promptVersion: 1,
      wantedMax: 1,
    });
    expect(await store().begin(beginArgs(B, { now: NOW + 1, limits }))).toMatchObject({
      kind: "need",
    });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(1);
  });
});

describe("wanted queue: leasing", () => {
  it("is for fetchers only", async () => {
    const reader = await newToken("r", "reader");
    const supplier = await newToken("s", "supplier");
    const fetcher = await newToken("f", "fetcher");
    await store().enqueueWanted(waiting(2), "feed", 0, NOW);
    const lease = (tokenHash: string | null) =>
      store().leaseWanted({ tokenHash, limit: 5, now: NOW });
    expect(await lease(null)).toEqual({ auth: "unauthorized", videos: [] });
    expect(await lease(await sha256Hex("rt_unknown"))).toEqual({
      auth: "unauthorized",
      videos: [],
    });
    expect(await lease(reader.hash)).toEqual({ auth: "forbidden", videos: [] });
    expect(await lease(supplier.hash)).toEqual({ auth: "forbidden", videos: [] });
    expect((await lease(fetcher.hash)).videos).toHaveLength(2);
    await store().revokeToken(fetcher.id, NOW);
    expect(await lease(fetcher.hash)).toEqual({ auth: "unauthorized", videos: [] });
  });

  it("hands out on-demand videos first, oldest first, and no more than asked", async () => {
    await store().enqueueWanted(["f0000000001"], "feed", 0, NOW);
    await store().enqueueWanted(["o0000000002"], "ondemand", 0, NOW + 2);
    await store().enqueueWanted(["o0000000001"], "ondemand", 0, NOW + 1);
    const fetcher = await newToken("f", "fetcher");
    const lease = (limit: number, now = NOW + 5) =>
      store().leaseWanted({ tokenHash: fetcher.hash, limit, now });
    expect((await lease(2)).videos).toEqual(["o0000000001", "o0000000002"]);
    expect((await lease(5)).videos).toEqual(["f0000000001"]);
    expect((await lease(5)).videos).toEqual([]);
  });

  it("clamps the limit to 1 to 20", async () => {
    await store().enqueueWanted(waiting(30), "feed", 0, NOW);
    const fetcher = await newToken("f", "fetcher");
    expect(
      (await store().leaseWanted({ tokenHash: fetcher.hash, limit: 0, now: NOW })).videos,
    ).toHaveLength(1);
    expect(
      (await store().leaseWanted({ tokenHash: fetcher.hash, limit: 99, now: NOW })).videos,
    ).toHaveLength(20);
  });

  it("reserves a video for ten minutes and then offers it again", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    const a = await newToken("a", "fetcher");
    const b = await newToken("b", "fetcher");
    const lease = (t: { hash: string }, now: number) =>
      store().leaseWanted({ tokenHash: t.hash, limit: 5, now });
    expect((await lease(a, NOW)).videos).toEqual(["w0000000001"]);
    expect((await store().stats(NOW + 1)).wanted.leased).toBe(1);
    expect((await lease(b, NOW + 599)).videos).toEqual([]);
    expect((await lease(b, NOW + 600)).videos).toEqual(["w0000000001"]);
  });

  it("spaces the retries 10 min x 2^(attempts - 1) apart, up to six leases", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    const fetcher = await newToken("f", "fetcher");
    const lease = (now: number) => store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now });
    const gaps = [10, 20, 40, 80, 160].map((m) => m * MIN);
    let now = NOW;
    for (const gap of gaps) {
      expect((await lease(now)).videos).toEqual(["w0000000001"]);
      // Not due a second early, and due on the second.
      expect((await lease(now + gap - 1)).videos).toEqual([]);
      now += gap;
    }
    expect((await lease(now)).videos).toEqual(["w0000000001"]);
  });

  it("gives up after six unanswered leases, with a long failed verdict", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    const fetcher = await newToken("f", "fetcher");
    const lease = (now: number) => store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now });
    let now = NOW;
    for (const gap of [10, 20, 40, 80, 160, 320].map((m) => m * MIN)) {
      expect((await lease(now)).videos).toEqual(["w0000000001"]);
      now += gap;
    }
    // The sixth lease ran 10 minutes and nobody answered: the row is retired, not offered.
    expect((await lease(now)).videos).toEqual([]);
    expect((await store().stats(now)).wanted).toEqual({
      admin: 0,
      ondemand: 0,
      push: 0,
      feed: 0,
      leased: 0,
    });
    expect(await store().peek("w0000000001", now)).toEqual({
      status: "none",
      reason: "failed",
      retryAfter: now + 7 * DAY,
    });
  });

  it("caps the gap at six hours", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    await runInDurableObject(store(), (_i, state) => {
      state.storage.sql.exec("UPDATE wanted SET attempts = 5, leased_until = 0");
    });
    const fetcher = await newToken("f", "fetcher");
    await store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now: NOW });
    const row = await runInDurableObject(store(), (_i, state) =>
      state.storage.sql.exec("SELECT attempts, not_before FROM wanted").one(),
    );
    expect(row).toEqual({ attempts: 6, not_before: NOW + 320 * MIN });
    await runInDurableObject(store(), (_i, state) => {
      state.storage.sql.exec("UPDATE wanted SET attempts = 40, leased_until = 0");
    });
    // Past the cap the row is retired before it can be offered again.
    expect(
      (await store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now: NOW })).videos,
    ).toEqual([]);
  });

  it("keeps an answer that arrived while the exhausted lease ran", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    const fetcher = await newToken("f", "fetcher");
    let now = NOW;
    for (const gap of [10, 20, 40, 80, 160, 320].map((m) => m * MIN)) {
      await store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now });
      now += gap;
    }
    await runInDurableObject(store(), (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO titles (video_id, key, prefix, status, title, attempts, created_at, updated_at)
         VALUES ('w0000000001', 'k', 'kkkk', 'ok', 'Kept', 1, 1, 1)`,
      );
    });
    await store().leaseWanted({ tokenHash: fetcher.hash, limit: 5, now });
    expect(await store().peek("w0000000001", now)).toEqual({ status: "ok", title: "Kept" });
  });

  it("is cleared when the video gets an answer, and by a purge", async () => {
    await store().enqueueWanted(["w0000000001", "w0000000002"], "feed", 0, NOW);
    await store().begin(beginArgs("w0000000001"));
    await finish("w0000000001", ok());
    expect((await store().stats(NOW)).wanted.feed).toBe(1);
    expect(await store().purge("w0000000002")).toBe(true);
    expect((await store().stats(NOW)).wanted.feed).toBe(0);
  });
});

describe("serverBatch", () => {
  const limits = { ytFetchPerMin: 100, dailyGenBudget: 1000, dailyHaikuUsdCap: 3 };

  it("leases due videos, marks them pending, and charges the budgets", async () => {
    await store().enqueueWanted(waiting(3), "feed", 0, NOW);
    const batch = await store().serverBatch(NOW, 2, limits);
    expect(batch).toHaveLength(2);
    const stats = await store().stats(NOW);
    expect(stats.titles.pending).toBe(2);
    expect(stats.today.generations).toBe(2);
    expect(stats.wanted.leased).toBe(2);
    // A caller asking for the same video now sees it as in flight.
    expect(await store().begin(beginArgs(batch[0] ?? ""))).toEqual({
      kind: "inflight",
      retryAfterSec: 10,
    });
  });

  it("holds a video it leased for 120 seconds, and offers it again after the back-off", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    expect(await store().serverBatch(NOW, 2, limits)).toEqual(["w0000000001"]);
    expect(await store().serverBatch(NOW + 120, 2, limits)).toEqual([]);
    expect(await store().serverBatch(NOW + 10 * MIN - 1, 2, limits)).toEqual([]);
    expect(await store().serverBatch(NOW + 10 * MIN, 2, limits)).toEqual(["w0000000001"]);
    expect(await store().serverBatch(NOW + 30 * MIN - 1, 2, limits)).toEqual([]);
    expect(await store().serverBatch(NOW + 30 * MIN, 2, limits)).toEqual(["w0000000001"]);
  });

  it("returns nothing while the breaker is open", async () => {
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    await store().enqueueWanted(waiting(2), "feed", 0, NOW);
    expect(await store().serverBatch(NOW + 60, 2, limits)).toEqual([]);
    expect(await store().serverBatch(NOW + 10 * MIN - 1, 2, limits)).toEqual([]);
    expect((await store().serverBatch(NOW + 10 * MIN, 2, limits)).length).toBeGreaterThan(0);
  });

  it("probes with one video once the pause is over, then runs full batches", async () => {
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    await store().enqueueWanted(waiting(4), "feed", 0, NOW);
    const probe = await store().serverBatch(NOW + 10 * MIN, 2, limits);
    expect(probe).toEqual([A]);
    // Still half-open until a read succeeds: a second tick probes with one again.
    await store().release(probe, NOW + 10 * MIN);
    expect(await store().serverBatch(NOW + 11 * MIN, 2, limits)).toHaveLength(1);
    await store().finish({
      videoId: A,
      outcome: ok(),
      now: NOW + 11 * MIN,
      promptVersion: 1,
      playerOk: true,
    });
    expect(await store().serverBatch(NOW + 12 * MIN, 2, limits)).toHaveLength(2);
  });

  it("respects the per-minute and daily budgets, down to what is left", async () => {
    await store().enqueueWanted(waiting(5), "feed", 0, NOW);
    expect(
      await store().serverBatch(NOW, 5, {
        ytFetchPerMin: 1,
        dailyGenBudget: 1000,
        dailyHaikuUsdCap: 3,
      }),
    ).toHaveLength(1);
    expect(
      await store().serverBatch(NOW, 5, {
        ytFetchPerMin: 1,
        dailyGenBudget: 1000,
        dailyHaikuUsdCap: 3,
      }),
    ).toEqual([]);
    expect(
      await store().serverBatch(NOW + MIN, 5, {
        ytFetchPerMin: 100,
        dailyGenBudget: 2,
        dailyHaikuUsdCap: 3,
      }),
    ).toHaveLength(1);
    expect(
      await store().serverBatch(NOW + 2 * MIN, 5, {
        ytFetchPerMin: 100,
        dailyGenBudget: 2,
        dailyHaikuUsdCap: 3,
      }),
    ).toEqual([]);
  });

  it("drops a video that got an answer meanwhile instead of generating it", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    await runInDurableObject(store(), (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO titles (video_id, key, prefix, status, title, attempts, created_at, updated_at)
         VALUES ('w0000000001', 'k', 'kkkk', 'ok', 'Already', 1, 1, 1)`,
      );
    });
    expect(await store().serverBatch(NOW, 2, limits)).toEqual([]);
    expect((await store().stats(NOW)).wanted.feed).toBe(0);
  });

  it("retires exhausted videos too", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    let now = NOW;
    for (const gap of [10, 20, 40, 80, 160].map((m) => m * MIN)) {
      expect(await store().serverBatch(now, 2, limits)).toEqual(["w0000000001"]);
      now += gap;
    }
    expect(await store().serverBatch(now, 2, limits)).toEqual(["w0000000001"]);
    expect(await store().serverBatch(now + 120, 2, limits)).toEqual([]);
    expect(await store().peek("w0000000001", now + 120)).toMatchObject({
      status: "none",
      reason: "failed",
    });
    expect((await store().stats(now + 120)).wanted.feed).toBe(0);
  });
});

describe("blocked runs and release", () => {
  it("gives a leased video back, due at once, without counting the attempt", async () => {
    await store().enqueueWanted(["w0000000001"], "feed", 0, NOW);
    const [id] = await store().serverBatch(NOW, 1, {
      ytFetchPerMin: 100,
      dailyGenBudget: 1000,
      dailyHaikuUsdCap: 3,
    });
    expect(id).toBe("w0000000001");
    await finish("w0000000001", { kind: "blocked" });
    const row = await runInDurableObject(store(), (_i, state) =>
      state.storage.sql.exec("SELECT leased_until, attempts FROM wanted").one(),
    );
    expect(row).toEqual({ leased_until: 0, attempts: 0 });
    // Still queued once, not twice.
    expect((await store().stats(NOW)).wanted.feed).toBe(1);
  });

  it("release drops the pending row and hands the lease back", async () => {
    await store().enqueueWanted(waiting(2), "feed", 0, NOW);
    const ids = await store().serverBatch(NOW, 2, {
      ytFetchPerMin: 100,
      dailyGenBudget: 1000,
      dailyHaikuUsdCap: 3,
    });
    await store().release(ids, NOW);
    const stats = await store().stats(NOW);
    expect(stats.titles.pending).toBe(0);
    expect(stats.wanted).toEqual({ admin: 0, ondemand: 0, push: 0, feed: 2, leased: 0 });
  });

  it("removes a finished video from the queue for every outcome", async () => {
    await store().enqueueWanted(["w0000000001", "w0000000002", "w0000000003"], "feed", 0, NOW);
    await finish("w0000000001", ok());
    await finish("w0000000002", none("community"));
    await finish("w0000000003", { kind: "error", message: "boom" });
    expect((await store().stats(NOW)).wanted.feed).toBe(0);
  });
});
