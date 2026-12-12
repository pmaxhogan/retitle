import { reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { runTick } from "../../src/api/tick.ts";
import type { GenLimits } from "../../src/store/types.ts";
import type { LlmStep, PipelineOutcome, RunRecord } from "../../src/types.ts";
import {
  beginArgs,
  call,
  DAY_START,
  env,
  get,
  harness,
  LIMITS,
  newToken,
  NOW,
  send,
  store,
} from "./helpers.ts";

const DAY = 86400;
const HAIKU = "claude-haiku-5-5";
const ADMIN = "test-admin-token";
const TO_DAY_END = DAY_START + DAY - NOW;

/** Haiku lists at $0.10 per million input tokens: this many million of them cost this many tenths. */
const MILLION = 1_000_000;
const inTokens = (millions: number): number => millions * MILLION;

beforeEach(async () => {
  await reset();
});

let counter = 0;
/** A fresh 11-character video id. */
const vid = (): string => `cap${String(++counter).padStart(8, "0")}`;

const step = (
  provider: string,
  model: string,
  round: number,
  result: LlmStep["result"],
  inputTokens?: number,
  outputTokens?: number,
): LlmStep => ({ provider, model, round, ms: 100, inputTokens, outputTokens, result });

const haikuStep = (
  round: number,
  result: LlmStep["result"],
  inputTokens?: number,
  outputTokens?: number,
): LlmStep => step("anthropic", HAIKU, round, result, inputTokens, outputTokens);

function runOf(steps: LlmStep[] | undefined, llm: Partial<NonNullable<RunRecord["llm"]>> = {}) {
  const last = steps?.[steps.length - 1];
  const record: RunRecord = {
    msTotal: 100,
    msRead: 10,
    msLlm: 90,
    community: "no",
    llm: {
      provider: last?.provider ?? "anthropic",
      model: last?.model ?? HAIKU,
      attempts: steps?.length ?? 1,
      steps,
      ...llm,
    },
  };
  return record;
}

const ok = (): PipelineOutcome => ({
  kind: "ok",
  title: "A Title",
  language: "en",
  provider: "anthropic",
  model: HAIKU,
  track: "asr",
});
const rejected = (): PipelineOutcome => ({
  kind: "none",
  reason: "declined",
  detail: "too thin",
  retryAfterSec: 3600,
});

/** Starts and finishes one generation at `now`, as the Worker does, recording `run`. */
async function spend(
  run: RunRecord,
  now = NOW,
  outcome: PipelineOutcome = ok(),
  limits: GenLimits = LIMITS,
): Promise<string> {
  const videoId = vid();
  expect((await store().begin(beginArgs(videoId, { now, limits }))).kind).toBe("go");
  await store().finish({ videoId, outcome, now, promptVersion: 3, run });
  return videoId;
}

const spendHaiku = (millionsIn: number, now = NOW) =>
  spend(runOf([haikuStep(1, "ok", inTokens(millionsIn), 30)]), now);

describe("the daily Haiku cap on the store's paths", () => {
  it("lets a generation start while the day's estimate is under the cap", async () => {
    await spendHaiku(29); // $2.90 of $3
    expect((await store().begin(beginArgs(vid()))).kind).toBe("go");
  });

  it("pauses until the end of the UTC day once the estimate is over the cap, and changes nothing", async () => {
    await spendHaiku(31); // $3.10
    const video = vid();
    expect(await store().begin(beginArgs(video))).toEqual({
      kind: "paused",
      retryAfterSec: TO_DAY_END,
    });
    expect(await store().peek(video, NOW)).toBeNull();
    expect((await store().stats(NOW)).today.generations).toBe(1);
  });

  it("pauses at exactly the cap, not only above it", async () => {
    const limits = { ...LIMITS, dailyHaikuUsdCap: 0.5 };
    await spend(runOf([haikuStep(1, "ok", undefined, MILLION)]), NOW, ok(), limits); // $0.50
    expect(await store().begin(beginArgs(vid(), { limits }))).toEqual({
      kind: "paused",
      retryAfterSec: TO_DAY_END,
    });
    // One cent more room and it goes.
    expect(
      (await store().begin(beginArgs(vid(), { limits: { ...limits, dailyHaikuUsdCap: 0.51 } })))
        .kind,
    ).toBe("go");
  });

  it("does not fall through to anything else: the answer is the count budget's own", async () => {
    await spendHaiku(31);
    const spent = await store().begin(
      beginArgs(vid(), { limits: { ...LIMITS, dailyGenBudget: 0 } }),
    );
    const capped = await store().begin(beginArgs(vid()));
    expect(capped).toEqual(spent);
  });

  it("pauses a supplier's data, the tick's batch and Generate now alike", async () => {
    const wanted = [vid(), vid(), vid()];
    await store().enqueueWanted(wanted, "feed", 0, NOW);
    const supplier = await newToken("phone", "supplier");
    await spendHaiku(31);

    expect(
      await store().beginSupply({
        tokenHash: supplier.hash,
        videoId: wanted[0] ?? "",
        now: NOW,
        publicMode: false,
        limits: LIMITS,
      }),
    ).toEqual({ kind: "paused", retryAfterSec: TO_DAY_END });
    expect(await store().serverBatch(NOW, 2, LIMITS)).toEqual([]);
    expect(await store().force(wanted[1] ?? "", NOW, LIMITS)).toEqual({
      kind: "paused",
      retryAfterSec: TO_DAY_END,
    });
    // Nothing was claimed, leased or queued by any of them.
    expect((await store().listQueue(10)).total).toBe(3);
    expect(await store().peek(wanted[0] ?? "", NOW)).toBeNull();
  });

  it("runs again on the next UTC day, on every path", async () => {
    const wanted = [vid(), vid()];
    await store().enqueueWanted(wanted, "feed", 0, NOW);
    await spendHaiku(31);
    expect((await store().begin(beginArgs(vid()))).kind).toBe("paused");

    const next = NOW + DAY;
    expect((await store().begin(beginArgs(vid(), { now: next }))).kind).toBe("go");
    expect(await store().serverBatch(next, 1, LIMITS)).toHaveLength(1);
    expect(await store().force(wanted[1] ?? "", next, LIMITS)).toMatchObject({ kind: "go" });
    // The day before keeps its figure.
    expect((await store().stats(next)).yesterday.haikuUsd).toBeCloseTo(3.100015, 6);
    expect((await store().stats(next)).today.haikuUsd).toBe(0);
  });

  it("counts the second step and the steps of a run whose title was rejected", async () => {
    // $1.60 for an answer the validator refused plus $1.60 for the retry the model declined.
    await spend(
      runOf([haikuStep(1, "invalid", inTokens(16), 20), haikuStep(2, "declined", inTokens(16), 5)]),
      NOW,
      rejected(),
    );
    expect((await store().stats(NOW)).today.haikuUsd).toBeCloseTo(3.2, 3);
    expect((await store().begin(beginArgs(vid()))).kind).toBe("paused");
  });

  it("counts a run that ended in an error after the model had been paid", async () => {
    await spend(runOf([haikuStep(1, "error", inTokens(31), 0)]), NOW, {
      kind: "error",
      message: "upstream",
    });
    expect((await store().begin(beginArgs(vid()))).kind).toBe("paused");
  });

  it("does not count the fallback provider, even next to a Haiku step of the same run", async () => {
    await spend(
      runOf([
        haikuStep(1, "invalid", inTokens(16), 20), // $1.60
        step("workers-ai", "@cf/deepseek-ai/deepseek-v4.1-flash-1017", 2, "ok", inTokens(500), 90),
      ]),
    );
    expect((await store().stats(NOW)).today.haikuUsd).toBeCloseTo(1.6, 3);
    expect((await store().begin(beginArgs(vid()))).kind).toBe("go");
  });

  it("does not count a Workers AI run at all", async () => {
    await spend(runOf([step("workers-ai", "m1", 1, "ok", inTokens(900), 900)]));
    expect((await store().stats(NOW)).today.haikuUsd).toBe(0);
    expect((await store().begin(beginArgs(vid()))).kind).toBe("go");
  });

  it("counts a call that reported no tokens as nothing", async () => {
    await spend(runOf([haikuStep(1, "error")]));
    expect((await store().stats(NOW)).today.haikuUsd).toBe(0);
  });

  it("counts a run recorded without its steps, as spend from before steps were kept", async () => {
    await spend(
      runOf(undefined, { provider: "anthropic", model: HAIKU, inputTokens: inTokens(31) }),
    );
    expect((await store().begin(beginArgs(vid()))).kind).toBe("paused");
  });

  it("prices an Anthropic model with no listed price like Haiku", async () => {
    await spend(runOf([step("anthropic", "claude-next-9", 1, "ok", inTokens(31), 30)]));
    expect((await store().begin(beginArgs(vid()))).kind).toBe("paused");
  });

  it("agrees with the admin usage view: the same recorded tokens, the same estimate", async () => {
    await spend(runOf([haikuStep(1, "invalid", 4000, 30), haikuStep(2, "ok", 4100, 25)]));
    await spend(runOf([step("workers-ai", "m1", 1, "ok", 700, 14)]));
    const usage = await store().usage(NOW, 7);
    const anthropic = usage.models.find((m) => m.provider === "anthropic");
    expect(anthropic?.costUsd).not.toBeNull();
    expect((await store().stats(NOW)).today.haikuUsd).toBeCloseTo(anthropic?.costUsd ?? -1, 12);
  });
});

describe("the daily Haiku cap on the HTTP paths", () => {
  const generate = (token: string, videoId: string) =>
    send("POST", "/v1/titles", { videoId }, token);

  it("answers a generate request 503 with the time to the day's end, and calls no model", async () => {
    await spendHaiku(31);
    const h = harness();
    const t = await newToken("reader", "reader");
    const { res } = await call(h.deps, generate(t.token, vid()));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(TO_DAY_END));
    expect(h.llm.requests).toHaveLength(0);
  });

  it("follows DAILY_HAIKU_USD_CAP: a higher cap lets the same day's request run", async () => {
    await spendHaiku(31);
    const h = harness();
    const t = await newToken("reader", "reader");
    const { res, settled } = await call(h.deps, generate(t.token, vid()), {
      DAILY_HAIKU_USD_CAP: "3.2",
    });
    await settled();
    expect(res.status).toBe(200);
    expect(h.llm.requests).toHaveLength(1);
  });

  it("treats a bad DAILY_HAIKU_USD_CAP as the default of 3", async () => {
    await spendHaiku(31);
    for (const bad of ["0", "-5", "lots", ""]) {
      const h = harness();
      const t = await newToken("reader", "reader");
      const { res } = await call(h.deps, generate(t.token, vid()), { DAILY_HAIKU_USD_CAP: bad });
      expect(res.status).toBe(503);
    }
  });

  it("pauses a supplied transcript", async () => {
    const id = vid();
    await store().enqueueWanted([id], "feed", 0, NOW);
    await spendHaiku(31);
    const h = harness();
    const t = await newToken("phone", "supplier");
    const payload = {
      video: {
        title: "T",
        author: "A",
        channelId: "UC1",
        lengthSeconds: 600,
        viewCount: 1,
        isCrawlable: true,
      },
      track: { languageCode: "en", kind: "asr" },
      segments: [[0, "hello there"]],
    };
    const { res } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: id, supply: payload }, t.token),
    );
    expect(res.status).toBe(503);
    expect(h.llm.requests).toHaveLength(0);
  });

  it("keeps the tick from reading or generating, and leaves the video queued", async () => {
    const id = vid();
    await store().enqueueWanted([id], "feed", 0, NOW);
    await spendHaiku(31);
    const h = harness();
    await runTick(env, h.deps, NOW);
    expect(h.youtube.calls).toEqual([]);
    expect(h.llm.requests).toHaveLength(0);
    expect((await store().stats(NOW)).wanted.feed).toBe(1);
    // The next day's tick takes it.
    await runTick(env, h.deps, NOW + DAY);
    expect(h.llm.requests).toHaveLength(1);
  });

  it("pauses the admin's Generate now, with the time the day ends", async () => {
    await spendHaiku(31);
    const h = harness();
    const { res, settled } = await call(
      h.deps,
      send("POST", "/admin/api/force", { video: vid() }, ADMIN),
    );
    await settled();
    expect(await res.json()).toMatchObject({ started: "paused", retryAfter: DAY_START + DAY });
    expect(h.llm.requests).toHaveLength(0);
  });
});

describe("the admin page and its stats", () => {
  const stats = async (envOver: Record<string, string> = {}) => {
    const h = harness();
    const { res } = await call(h.deps, send("GET", "/admin/api/stats", undefined, ADMIN), envOver);
    return (await res.json()) as Record<string, unknown>;
  };

  it("reports the cap and both days' spend", async () => {
    await spendHaiku(10, NOW - DAY); // $1.00 yesterday
    await spendHaiku(5); // $0.50 today
    const s = await stats();
    expect(s["haikuUsdCap"]).toBe(3);
    expect((s["today"] as { haikuUsd: number }).haikuUsd).toBeCloseTo(0.5, 3);
    expect((s["yesterday"] as { haikuUsd: number }).haikuUsd).toBeCloseTo(1.0, 3);
  });

  it("reports the configured cap and falls back to 3 for junk", async () => {
    expect((await stats({ DAILY_HAIKU_USD_CAP: "7.5" }))["haikuUsdCap"]).toBe(7.5);
    expect((await stats({ DAILY_HAIKU_USD_CAP: "-1" }))["haikuUsdCap"]).toBe(3);
  });

  it("shows a Haiku spend row next to the generations row", async () => {
    const h = harness();
    const html = await (await call(h.deps, get("/admin"))).res.text();
    expect(html).toContain('"Haiku spend" + (isNum(haikuCap) ? " (of cap)" : "")');
    expect(html).toContain("s.haikuUsdCap");
    expect(html.indexOf('"Generations"')).toBeLessThan(html.indexOf('"Haiku spend"'));
    expect(html.indexOf('"Haiku spend"')).toBeLessThan(html.indexOf('"Lookups (reads)"'));
  });
});
