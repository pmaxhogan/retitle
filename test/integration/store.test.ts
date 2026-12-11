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
      { id: made.id, label: "phone", createdAt: NOW, revokedAt: null },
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
    expect(await store().begin(beginArgs(A))).toEqual({ kind: "go" });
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
    const limits = { ...LIMITS, genPerMin: 1, ytFetchPerMin: 0 };
    expect((await store().begin(beginArgs(A, { tokenHash: t.hash, limits }))).kind).toBe("paused");
    expect(
      (
        await store().begin(
          beginArgs(A, { tokenHash: t.hash, limits: { ...LIMITS, genPerMin: 1 } }),
        )
      ).kind,
    ).toBe("go");
  });
});

describe("begin: global budgets", () => {
  it("pauses when the per-minute YouTube budget is spent, until the next minute", async () => {
    const limits = { ...LIMITS, ytFetchPerMin: 2 };
    expect((await store().begin(beginArgs("v0000000001", { limits }))).kind).toBe("go");
    expect((await store().begin(beginArgs("v0000000002", { limits }))).kind).toBe("go");
    expect(await store().begin(beginArgs("v0000000003", { limits }))).toEqual({
      kind: "paused",
      retryAfterSec: MIN - (NOW % MIN),
    });
    expect((await store().begin(beginArgs("v0000000003", { limits, now: NOW + MIN }))).kind).toBe(
      "go",
    );
  });

  it("pauses when the daily budget is spent, until the next UTC day", async () => {
    const limits = { ...LIMITS, dailyGenBudget: 2 };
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
    expect(await finish(A, ok("Stored"))).toEqual({
      kind: "response",
      response: { status: "ok", title: "Stored" },
    });
  });

  it("stores a none verdict with the larger of the outcome's and the ladder's wait", async () => {
    const res = await generate(A, none("community", 3 * HOUR));
    expect(res).toEqual({
      kind: "response",
      response: { status: "none", reason: "community", retryAfter: NOW + 3 * HOUR },
    });
    // community does not climb the ladder, so a short request wait is kept as is.
    expect((await generate(B, none("declined", 30))).kind).toBe("response");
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
      if (res.kind !== "response" || res.response.status !== "none")
        throw new Error("expected none");
      waits.push(res.response.retryAfter - now);
      now = res.response.retryAfter;
    }
    expect(waits).toEqual([15 * MIN, HOUR, 6 * HOUR, DAY, 7 * DAY, 7 * DAY]);
  });

  it("climbs the same way for failed, and honours a longer outcome wait", async () => {
    let now = NOW;
    await store().begin(beginArgs(A, { now }));
    expect(
      await store().finish({ videoId: A, outcome: none("failed", 5 * MIN), now, promptVersion: 1 }),
    ).toMatchObject({
      response: { retryAfter: now + 15 * MIN },
    });
    now += 15 * MIN;
    await store().begin(beginArgs(A, { now }));
    expect(
      await store().finish({ videoId: A, outcome: none("failed", 2 * DAY), now, promptVersion: 1 }),
    ).toMatchObject({
      response: { retryAfter: now + 2 * DAY },
    });
  });

  it("turns an error into a failed verdict that starts at 5 minutes", async () => {
    const long = "e".repeat(500);
    const first = await generate(A, { kind: "error", message: long });
    expect(first).toEqual({
      kind: "response",
      response: { status: "none", reason: "failed", retryAfter: NOW + 5 * MIN },
    });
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
    ).toMatchObject({ response: { retryAfter: later + 15 * MIN } });
  });

  it("finishes a video that has no row yet", async () => {
    expect(await finish(A, ok("No begin"))).toMatchObject({ response: { status: "ok" } });
    expect(await finish("zzzzzzzzzzz", none("community", 100))).toMatchObject({
      response: { status: "none", reason: "community" },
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
  it("opens for 5 minutes on a block, drops the pending row, and pauses everyone", async () => {
    await store().begin(beginArgs(A));
    const res = await finish(A, { kind: "blocked" });
    expect(res).toEqual({ kind: "paused", retryAfterSec: 5 * MIN });
    expect(await dumpStore()).not.toContain(A);

    expect(await store().begin(beginArgs(B, { now: NOW + 60 }))).toEqual({
      kind: "paused",
      retryAfterSec: 4 * MIN,
    });
    // The paused video's own row never existed, and a cached answer is still served.
    expect((await store().begin(beginArgs(B, { now: NOW + 5 * MIN }))).kind).toBe("go");
  });

  it("doubles on each consecutive block up to an hour, and an ok resets it", async () => {
    let now = NOW;
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      expect((await store().begin(beginArgs(A, { now }))).kind).toBe("go");
      const res = await store().finish({
        videoId: A,
        outcome: { kind: "blocked" },
        now,
        promptVersion: 1,
      });
      if (res.kind !== "paused") throw new Error("expected paused");
      waits.push(res.retryAfterSec);
      now += res.retryAfterSec;
    }
    expect(waits).toEqual([5 * MIN, 10 * MIN, 20 * MIN, 40 * MIN, HOUR, HOUR]);

    await store().begin(beginArgs(B, { now }));
    await finish(B, ok(), now);
    expect((await store().stats(now)).breaker.consecutive).toBe(0);
    await store().begin(beginArgs(A, { now: now + 1 }));
    expect(await finish(A, { kind: "blocked" }, now + 1)).toEqual({
      kind: "paused",
      retryAfterSec: 5 * MIN,
    });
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
      titles: { ok: 1, none: { community: 2, no_transcript: 1 }, pending: 1 },
      tokens: { active: 1, revoked: 1 },
      breaker: { open: false, until: 0, consecutive: 0 },
      today: { generations: 5, reads: 2 },
    });
    // Another day starts from zero.
    expect((await store().stats(NOW + DAY)).today).toEqual({ generations: 0, reads: 0 });
  });

  it("reports an open breaker", async () => {
    await store().begin(beginArgs(A));
    await finish(A, { kind: "blocked" });
    expect((await store().stats(NOW)).breaker).toEqual({
      open: true,
      until: NOW + 5 * MIN,
      consecutive: 1,
    });
    expect((await store().stats(NOW + 5 * MIN)).breaker.open).toBe(false);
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
