import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import type { FinishArgs, WantedOrigin } from "../../src/store/types.ts";
import type { LlmStep, PipelineOutcome, RunRecord } from "../../src/types.ts";
import { beginArgs, DAY_START, dumpStore, env, LIMITS, newToken, NOW, store } from "./helpers.ts";

const MIN = 60;
const HOUR = 3600;
const DAY = 86400;
const MINUTE_START = NOW - (NOW % MIN);
const BLOCKED = "blockedvid1";

/** An 11-character id from a number. */
const vid = (n: number): string => `vid${String(n).padStart(8, "0")}`;

beforeEach(async () => {
  await reset();
});

const STEP: LlmStep = {
  provider: "workers-ai",
  model: "m1",
  round: 1,
  ms: 900,
  inputTokens: 700,
  outputTokens: 14,
  result: "ok",
  answer: '{"title": "A Fine Title"}',
};

function runRec(over: Partial<RunRecord> = {}): RunRecord {
  return {
    msTotal: 1500,
    msRead: 400,
    msLlm: 1000,
    community: "no",
    video: {
      title: "Original Title",
      channel: "A Channel",
      channelId: "UC123",
      lengthSeconds: 600,
      viewCount: 1000,
    },
    transcript: {
      text: "hello there ".repeat(40),
      speechChars: 480,
      sampled: false,
      language: "en",
      track: "asr",
    },
    llm: {
      provider: "workers-ai",
      model: "m1",
      attempts: 1,
      inputTokens: 700,
      outputTokens: 14,
      steps: [STEP],
    },
    ...over,
  };
}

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
  detail = "d",
): PipelineOutcome => ({ kind: "none", reason, detail, retryAfterSec: retry });

function finishRun(
  videoId: string,
  outcome: PipelineOutcome,
  run: RunRecord | null = runRec(),
  over: Partial<FinishArgs> = {},
) {
  return store().finish({
    videoId,
    outcome,
    now: NOW,
    promptVersion: 3,
    run: run ?? undefined,
    ...over,
  });
}

/** begin, then finish with a run, as the Worker does. */
async function generate(
  videoId: string,
  outcome: PipelineOutcome,
  run: RunRecord | null = runRec(),
  now = NOW,
  over: Partial<FinishArgs> = {},
) {
  const begun = await store().begin(beginArgs(videoId, { now }));
  expect(begun.kind).toBe("go");
  return store().finish({
    videoId,
    outcome,
    now,
    promptVersion: 3,
    run: run ?? undefined,
    ...over,
  });
}

type Row = Record<string, unknown>;

function sqlRows(query: string, ...params: (string | number)[]): Promise<Row[]> {
  return runInDurableObject(store(), (_i, state) =>
    state.storage.sql.exec(query, ...params).toArray(),
  ) as Promise<Row[]>;
}

const runRows = (videoId?: string): Promise<Row[]> =>
  videoId === undefined
    ? sqlRows("SELECT * FROM runs ORDER BY id")
    : sqlRows("SELECT * FROM runs WHERE video_id = ? ORDER BY id", videoId);

async function counterValue(key: string, win: number): Promise<number> {
  const rows = await sqlRows("SELECT count FROM counters WHERE key = ? AND win = ?", key, win);
  return rows.length === 0 ? 0 : Number(rows[0]?.["count"]);
}

const FORCE_LIMITS = { ytFetchPerMin: 1000, dailyGenBudget: 100_000, dailyHaikuUsdCap: 3 };

async function openBreaker(): Promise<void> {
  await store().finish({
    videoId: BLOCKED,
    outcome: { kind: "blocked" },
    now: NOW,
    promptVersion: 3,
  });
  expect((await store().stats(NOW)).breaker.open).toBe(true);
}

// ------------------------------------------------------------------ run rows

describe("runs: one row per finish", () => {
  it("writes every column for a title", async () => {
    await generate(vid(1), ok("Fresh Title"));
    const [row, ...rest] = await runRows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      video_id: vid(1),
      at: NOW,
      origin: "ondemand",
      source: "server",
      outcome: "ok",
      reason: null,
      detail: null,
      title: "Fresh Title",
      community: "no",
      original_title: "Original Title",
      channel: "A Channel",
      channel_id: "UC123",
      length_s: 600,
      views: 1000,
      language: "en",
      track: "asr",
      transcript: "hello there ".repeat(40),
      transcript_chars: 480,
      speech_chars: 480,
      sampled: 0,
      provider: "workers-ai",
      model: "m1",
      prompt_version: 3,
      llm_attempts: 1,
      input_tokens: 700,
      output_tokens: 14,
      ms_total: 1500,
      ms_read: 400,
      ms_llm: 1000,
    });
    expect(JSON.parse(String(row?.["steps"]))).toEqual([STEP]);
  });

  it("writes no row when the caller sends no run", async () => {
    await generate(vid(1), ok(), null);
    expect(await runRows()).toEqual([]);
    expect(await store().peek(vid(1), NOW)).toEqual({ status: "ok", title: "A Title" });
  });

  it("writes a row for a decline, with the reason and detail, keeping the video and transcript", async () => {
    await generate(vid(1), none("declined", 30 * DAY, "music"));
    const [row] = await runRows();
    expect(row).toMatchObject({
      outcome: "none",
      reason: "declined",
      detail: "music",
      title: null,
      original_title: "Original Title",
      channel: "A Channel",
    });
    expect(row?.["transcript"]).not.toBeNull();
  });

  it("writes a row for a model failure that the pipeline mapped to none/failed", async () => {
    await generate(vid(1), none("failed", 300, "all providers failed"));
    expect(await runRows()).toMatchObject([
      { outcome: "none", reason: "failed", detail: "all providers failed" },
    ]);
  });

  it("writes an error outcome as outcome error, reason failed, with the message as detail", async () => {
    await generate(vid(1), { kind: "error", message: "timedtext 429" });
    expect(await runRows()).toMatchObject([
      {
        outcome: "error",
        reason: "failed",
        detail: "timedtext 429",
        title: null,
        original_title: "Original Title",
      },
    ]);
  });

  it("keeps the video, and no transcript, for no_transcript", async () => {
    const run = runRec({ transcript: undefined, llm: undefined, msLlm: undefined });
    await generate(vid(1), none("no_transcript", 900, "no_track"), run);
    const [row] = await runRows();
    expect(row).toMatchObject({
      outcome: "none",
      reason: "no_transcript",
      detail: "no_track",
      original_title: "Original Title",
      transcript: null,
      transcript_chars: null,
      speech_chars: null,
      sampled: null,
      language: null,
      track: null,
      provider: null,
      model: null,
      llm_attempts: null,
      input_tokens: null,
      ms_llm: null,
      steps: null,
    });
  });

  it("records a supplied run as source supplied", async () => {
    await store().finish({
      videoId: vid(1),
      outcome: ok(),
      now: NOW,
      promptVersion: 3,
      source: "supplied",
      run: runRec(),
    });
    expect(await runRows()).toMatchObject([{ source: "supplied", outcome: "ok" }]);
  });

  it("keeps a run per finish: a second run for the same video is a second row", async () => {
    await generate(vid(1), ok("First"), runRec(), NOW);
    await finishRun(vid(1), ok("Second"), runRec(), { now: NOW + 5 });
    expect((await runRows(vid(1))).map((r) => [r["title"], r["at"]])).toEqual([
      ["First", NOW],
      ["Second", NOW + 5],
    ]);
  });

  it("cuts a long title, channel and transcript to a bound, keeping the true transcript length", async () => {
    const run = runRec({
      video: {
        title: "t".repeat(1000),
        channel: "c".repeat(1000),
        channelId: "UC" + "x".repeat(100),
        lengthSeconds: 1,
        viewCount: null,
      },
      transcript: {
        text: "w".repeat(70_000),
        speechChars: 70_000,
        sampled: true,
        language: "en",
        track: "manual",
      },
    });
    await generate(vid(1), ok(), run);
    const [row] = await runRows();
    expect(String(row?.["original_title"])).toHaveLength(300);
    expect(String(row?.["channel"])).toHaveLength(300);
    expect(String(row?.["channel_id"]).length).toBeLessThanOrEqual(64);
    expect(String(row?.["transcript"])).toHaveLength(64_000);
    expect(row?.["transcript_chars"]).toBe(70_000);
    expect(row).toMatchObject({ views: null, sampled: 1, track: "manual" });
  });
});

describe("runs: what is never kept", () => {
  it("drops the video and the transcript for an ineligible verdict, even if the caller sends them", async () => {
    await generate(vid(1), none("ineligible", 7 * DAY, "unlisted"));
    const [row] = await runRows();
    expect(row).toMatchObject({
      outcome: "none",
      reason: "ineligible",
      detail: "unlisted",
      community: "no",
      original_title: null,
      channel: null,
      channel_id: null,
      length_s: null,
      views: null,
      transcript: null,
      transcript_chars: null,
      speech_chars: null,
      language: null,
      track: null,
    });
    const text = JSON.stringify(row);
    for (const secret of ["Original Title", "A Channel", "UC123", "hello there"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("drops the video and the transcript for a community verdict, keeping the verdict itself", async () => {
    await generate(vid(1), none("community", DAY, "community_title"), runRec({ community: "yes" }));
    const [row] = await runRows();
    expect(row).toMatchObject({
      reason: "community",
      community: "yes",
      original_title: null,
      channel: null,
      transcript: null,
    });
    expect(JSON.stringify(row)).not.toContain("Original Title");
  });

  it("drops them for a supplier's unconfirmed 'gone' as well", async () => {
    await store().begin(beginArgs(vid(1)));
    await store().finish({
      videoId: vid(1),
      outcome: none("ineligible", 7 * DAY, "unavailable"),
      now: NOW,
      promptVersion: 3,
      unconfirmed: true,
      run: runRec(),
    });
    const [row] = await runRows();
    expect(row).toMatchObject({
      outcome: "none",
      reason: "ineligible",
      detail: "unconfirmed",
      original_title: null,
      channel: null,
      transcript: null,
    });
  });

  it("does not record a bot check, but still opens the breaker", async () => {
    await store().begin(beginArgs(vid(1)));
    const answer = await finishRun(vid(1), { kind: "blocked" });
    expect(answer).toMatchObject({ status: "need" });
    expect(await runRows()).toEqual([]);
    expect((await store().stats(NOW)).breaker.open).toBe(true);
  });

  it("does not record a bot check that carries an admin origin either", async () => {
    await finishRun(vid(1), { kind: "blocked" }, runRec(), { origin: "admin" });
    expect(await runRows()).toEqual([]);
  });

  it("keeps no token id, token, hash, label or address in a run", async () => {
    const t = await newToken("my-private-phone", "supplier");
    await store().begin(beginArgs(vid(1), { tokenHash: t.hash, publicMode: false }));
    await finishRun(vid(1), ok());
    const rows = JSON.stringify(await runRows());
    for (const secret of [t.id, t.token, t.hash, "my-private-phone", "reader", "supplier"]) {
      expect(rows).not.toContain(secret);
    }
    expect(await dumpStore()).not.toContain(t.token);
  });
});

describe("runs: origin", () => {
  const originOf = async (videoId: string) => (await runRows(videoId))[0]?.["origin"];

  it("is on demand when nothing says otherwise", async () => {
    await generate(vid(1), ok());
    expect(await originOf(vid(1))).toBe("ondemand");
  });

  it.each(["push", "feed", "ondemand", "admin"] as WantedOrigin[])(
    "is the queue row's origin when there is one: %s",
    async (origin) => {
      await store().enqueueWanted([vid(1)], origin, 0, NOW);
      await finishRun(vid(1), ok());
      expect(await originOf(vid(1))).toBe(origin);
    },
  );

  it("is the caller's origin ahead of the queue row's", async () => {
    await store().enqueueWanted([vid(1)], "feed", 0, NOW);
    await finishRun(vid(1), ok(), runRec(), { origin: "admin" });
    expect(await originOf(vid(1))).toBe("admin");
    await finishRun(vid(2), ok(), runRec(), { origin: "push" });
    expect(await originOf(vid(2))).toBe("push");
  });
});

// ------------------------------------------------------------------ retention

describe("runs: transcript retention", () => {
  const T = NOW;

  it("keeps the 90 day default from wrangler.jsonc", () => {
    expect(env.TRANSCRIPT_DAYS).toBe("90");
  });

  it("sets transcript text to NULL once older than the keep time, and keeps the rest", async () => {
    await finishRun(vid(1), ok("Old"), runRec(), { now: T });
    await finishRun(vid(2), ok("Newer"), runRec(), { now: T + 89 * DAY });
    expect((await runRows(vid(1)))[0]?.["transcript"]).not.toBeNull();

    // 91 days on, the first run is past 90 days and the second is not.
    await finishRun(vid(3), ok("Newest"), runRec(), { now: T + 91 * DAY });
    const [old] = await runRows(vid(1));
    expect(old).toMatchObject({
      transcript: null,
      transcript_chars: 480,
      speech_chars: 480,
      original_title: "Original Title",
      title: "Old",
      steps: JSON.stringify([STEP]),
    });
    expect((await runRows(vid(2)))[0]?.["transcript"]).not.toBeNull();
    expect((await runRows(vid(3)))[0]?.["transcript"]).not.toBeNull();
  });

  it("estimates the cost of a run from its calls, in the list, the detail and the usage", async () => {
    const haiku = "claude-haiku-5-5";
    const deepseek = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
    const call = (provider: string, model: string, result: LlmStep["result"]): LlmStep => ({
      ...STEP,
      provider,
      model,
      result,
      inputTokens: 4000,
      outputTokens: 30,
    });
    await finishRun(
      vid(1),
      {
        kind: "ok",
        title: "A Title",
        language: "en",
        provider: "workers-ai",
        model: deepseek,
        track: "asr",
      },
      runRec({
        llm: {
          provider: "workers-ai",
          model: deepseek,
          attempts: 2,
          inputTokens: 8000,
          outputTokens: 60,
          steps: [call("anthropic", haiku, "invalid"), call("workers-ai", deepseek, "ok")],
        },
      }),
    );
    // One call of each model: 4000 in and 30 out at $0.10/$0.50 and at $0.30/$1.20 per million.
    const expected = 0.000415 + 0.001236;
    const listed = (await store().listVideos({ limit: 10 })).videos[0];
    expect(listed?.run?.costUsd).toBeCloseTo(expected, 10);
    const detail = await store().getVideo(vid(1));
    expect(detail?.runs[0]?.llm?.costUsd).toBeCloseTo(expected, 10);
    const { models } = await store().usage(NOW, 14);
    expect(
      models.map((m) => [m.model, m.costUsd === null ? null : Number(m.costUsd.toFixed(6))]),
    ).toEqual(
      expect.arrayContaining([
        [haiku, 0.000415],
        [deepseek, 0.001236],
      ]),
    );
  });

  it("shows the cleared transcript as text null with its length in getVideo", async () => {
    await finishRun(vid(1), ok(), runRec(), { now: T });
    await finishRun(vid(2), ok(), runRec(), { now: T + 100 * DAY });
    const detail = await store().getVideo(vid(1));
    expect(detail?.runs[0]?.transcript).toEqual({
      text: null,
      chars: 480,
      speechChars: 480,
      sampled: false,
      language: "en",
      track: "asr",
    });
  });

  it("checks at most once an hour", async () => {
    await finishRun(vid(1), ok(), runRec(), { now: T });
    // First prune after the old run: it is cleared and the clock is stamped.
    await finishRun(vid(2), ok(), runRec(), { now: T + 100 * DAY });
    expect((await runRows(vid(1)))[0]?.["transcript"]).toBeNull();

    // An old run appears (a clock that moved back, an import); within the hour it is left alone.
    await sqlRows(
      `INSERT INTO runs (video_id, at, origin, source, outcome, transcript, transcript_chars)
       VALUES (?, ?, 'ondemand', 'server', 'ok', 'still here', 10)`,
      vid(9),
      T,
    );
    await finishRun(vid(3), ok(), runRec(), { now: T + 100 * DAY + 30 * MIN });
    expect((await runRows(vid(9)))[0]?.["transcript"]).toBe("still here");

    await finishRun(vid(4), ok(), runRec(), { now: T + 100 * DAY + HOUR });
    expect((await runRows(vid(9)))[0]?.["transcript"]).toBeNull();
  });

  it("does not check when nothing is recorded: a finish without a run leaves the text alone", async () => {
    await finishRun(vid(1), ok(), runRec(), { now: T });
    await finishRun(vid(2), ok(), null, { now: T + 200 * DAY });
    expect((await runRows(vid(1)))[0]?.["transcript"]).not.toBeNull();
  });
});

// ------------------------------------------------------------------ purge

describe("runs: a record is deleted after a year", () => {
  it("removes run rows older than 365 days and keeps the stored answer", async () => {
    await generate(vid(1), ok("Old"), runRec(), NOW);
    await generate(vid(2), ok("Recent"), runRec(), NOW + 2 * DAY);
    await generate(vid(3), ok("Now"), runRec(), NOW + 366 * DAY);
    expect(await runRows(vid(1))).toEqual([]);
    expect(await runRows(vid(2))).toHaveLength(1);
    expect(await runRows(vid(3))).toHaveLength(1);
    const old = await store().getVideo(vid(1));
    expect(old?.current).toMatchObject({ title: "Old" });
    expect(old?.runs).toEqual([]);
    const listed = (await store().listVideos({ limit: 10 })).videos;
    expect(listed.find((v) => v.videoId === vid(1))?.run).toBeNull();
  });
});

describe("purge and runs", () => {
  it("removes a video's runs with its answer and queue row, and leaves other videos alone", async () => {
    await generate(vid(1), ok());
    await generate(vid(2), ok());
    await store().enqueueWanted([vid(1)], "feed", 0, NOW);
    expect(await store().purge(vid(1))).toBe(true);
    expect(await runRows(vid(1))).toEqual([]);
    expect(await runRows(vid(2))).toHaveLength(1);
    expect(await store().getVideo(vid(1))).toBeNull();
    expect(await store().peek(vid(1), NOW)).toBeNull();
  });

  it("returns true when only runs existed, and false when nothing did", async () => {
    await sqlRows(
      "INSERT INTO runs (video_id, at, origin, source, outcome) VALUES (?, ?, 'admin', 'server', 'ok')",
      vid(1),
      NOW,
    );
    expect(await store().purge(vid(1))).toBe(true);
    expect(await runRows()).toEqual([]);
    expect(await store().purge(vid(1))).toBe(false);
    expect(await store().purge(vid(7))).toBe(false);
  });
});

// ------------------------------------------------------------------ force

type Seed = "new" | "ok" | "backoff" | "unlisted";
const SEEDS: Seed[] = ["new", "ok", "backoff", "unlisted"];

async function seedVideo(seed: Seed, videoId: string): Promise<void> {
  if (seed === "ok") await generate(videoId, ok("Old stored title"));
  if (seed === "backoff") await generate(videoId, none("declined", 30 * DAY, "music"));
  if (seed === "unlisted") await generate(videoId, none("ineligible", 7 * DAY, "unlisted"));
}

describe.each(SEEDS)("force: %s video", (seed) => {
  const ID = vid(1);

  describe("breaker closed", () => {
    it("claims the video, counts one read and one generation, and sets the old answer aside", async () => {
      await seedVideo(seed, ID);
      const before = {
        yt: await counterValue("g:yt:min", MINUTE_START),
        gen: await counterValue("g:gen:day", DAY_START),
        runs: (await runRows(ID)).length,
      };
      expect(await store().force(ID, NOW, FORCE_LIMITS)).toEqual({ kind: "go" });

      const detail = await store().getVideo(ID);
      expect(detail?.current).toMatchObject({ status: "pending", title: null, reason: null });
      expect(await store().peek(ID, NOW)).toBeNull();
      expect(await counterValue("g:yt:min", MINUTE_START)).toBe(before.yt + 1);
      expect(await counterValue("g:gen:day", DAY_START)).toBe(before.gen + 1);
      // The history stays.
      expect(await runRows(ID)).toHaveLength(before.runs);
      expect(detail?.runs).toHaveLength(before.runs);
    });

    it("lets the next caller see the video as in flight, not cached", async () => {
      await seedVideo(seed, ID);
      await store().force(ID, NOW, FORCE_LIMITS);
      const again = await store().begin(beginArgs(ID, { now: NOW + 1 }));
      expect(again.kind).toBe("inflight");
    });

    it("stores the new answer and a run with origin admin when told so", async () => {
      await seedVideo(seed, ID);
      await store().force(ID, NOW + 10, FORCE_LIMITS);
      await finishRun(ID, ok("Forced title"), runRec(), { now: NOW + 12, origin: "admin" });
      expect(await store().peek(ID, NOW + 12)).toEqual({ status: "ok", title: "Forced title" });
      const runs = await runRows(ID);
      expect(runs[runs.length - 1]).toMatchObject({ origin: "admin", title: "Forced title" });
    });
  });

  describe("breaker open", () => {
    it("queues the video for a fetcher as an admin row due now, and leaves the counters alone", async () => {
      await seedVideo(seed, ID);
      await openBreaker();
      const before = {
        yt: await counterValue("g:yt:min", MINUTE_START),
        gen: await counterValue("g:gen:day", DAY_START),
        runs: (await runRows(ID)).length,
      };
      expect(await store().force(ID, NOW + 5, FORCE_LIMITS)).toEqual({
        kind: "queued",
        why: "breaker",
      });
      const detail = await store().getVideo(ID);
      expect(detail?.current).toBeNull();
      expect(detail?.queue).toEqual({
        origin: "admin",
        notBefore: NOW + 5,
        leasedUntil: 0,
        attempts: 0,
        createdAt: NOW + 5,
      });
      expect(await store().peek(ID, NOW + 5)).toBeNull();
      expect(await counterValue("g:yt:min", MINUTE_START)).toBe(before.yt);
      expect(await counterValue("g:gen:day", DAY_START)).toBe(before.gen);
      expect(detail?.runs).toHaveLength(before.runs);
    });
  });
});

describe("force: other states", () => {
  const ID = vid(1);

  it("says inflight, and changes nothing, for a video another call is generating right now", async () => {
    await store().begin(beginArgs(ID));
    const before = {
      detail: await store().getVideo(ID),
      yt: await counterValue("g:yt:min", MINUTE_START),
      gen: await counterValue("g:gen:day", DAY_START),
    };
    expect(await store().force(ID, NOW + 5, FORCE_LIMITS)).toEqual({ kind: "inflight" });
    expect(await store().getVideo(ID)).toEqual(before.detail);
    expect(await counterValue("g:yt:min", MINUTE_START)).toBe(before.yt);
    expect(await counterValue("g:gen:day", DAY_START)).toBe(before.gen);
    expect((await store().listQueue(10)).total).toBe(0);
  });

  it("says inflight even with the breaker open, queueing nothing", async () => {
    await store().begin(beginArgs(ID));
    await openBreaker();
    expect(await store().force(ID, NOW + 5, FORCE_LIMITS)).toEqual({ kind: "inflight" });
    expect((await store().listQueue(10)).total).toBe(1);
    expect((await store().listQueue(10)).queue[0]?.videoId).toBe(BLOCKED);
  });

  it("goes ahead when the pending row is older than a minute", async () => {
    await store().begin(beginArgs(ID));
    expect(await store().force(ID, NOW + 61, FORCE_LIMITS)).toEqual({ kind: "go" });
  });

  it("is paused, with the time to the next UTC day, when the day's budget is used, changing nothing", async () => {
    await generate(ID, ok("Stays"));
    const budget = await counterValue("g:gen:day", DAY_START);
    const before = await store().getVideo(ID);
    const out = await store().force(ID, NOW + 5, {
      ytFetchPerMin: 1000,
      dailyGenBudget: budget,
      dailyHaikuUsdCap: 3,
    });
    expect(out).toEqual({ kind: "paused", retryAfterSec: DAY_START + DAY - (NOW + 5) });
    expect(await store().getVideo(ID)).toEqual(before);
    expect(await store().peek(ID, NOW + 5)).toEqual({ status: "ok", title: "Stays" });
    expect(await counterValue("g:gen:day", DAY_START)).toBe(budget);
  });

  it("is paused ahead of queueing when the breaker is open too", async () => {
    await openBreaker();
    const out = await store().force(ID, NOW + 5, {
      ytFetchPerMin: 1000,
      dailyGenBudget: 0,
      dailyHaikuUsdCap: 3,
    });
    expect(out.kind).toBe("paused");
    expect(await store().getVideo(ID)).toBeNull();
  });

  it("queues with why pacing when the minute's reads are used up, and goes when there is room", async () => {
    await store().begin(beginArgs(vid(2)));
    expect(
      await store().force(ID, NOW + 5, {
        ytFetchPerMin: 1,
        dailyGenBudget: 100_000,
        dailyHaikuUsdCap: 3,
      }),
    ).toEqual({
      kind: "queued",
      why: "pacing",
    });
    expect((await store().getVideo(ID))?.queue?.origin).toBe("admin");
    // The next minute has room.
    expect(
      await store().force(vid(3), NOW + MIN, {
        ytFetchPerMin: 1,
        dailyGenBudget: 100_000,
        dailyHaikuUsdCap: 3,
      }),
    ).toEqual({ kind: "go" });
  });

  it("turns an existing queue row into an admin row, due now, with a fresh attempt count", async () => {
    await openBreaker();
    await store().enqueueWanted([ID], "feed", NOW + 3 * HOUR, NOW);
    await sqlRows("UPDATE wanted SET attempts = 3 WHERE video_id = ?", ID);
    await store().force(ID, NOW + 5, FORCE_LIMITS);
    expect((await store().getVideo(ID))?.queue).toEqual({
      origin: "admin",
      notBefore: NOW + 5,
      leasedUntil: 0,
      attempts: 0,
      createdAt: NOW,
    });
  });

  it("keeps an active lease when it turns a leased row into an admin row", async () => {
    const f = await newToken("fetcher", "fetcher");
    await store().enqueueWanted([ID], "push", 0, NOW);
    expect((await store().leaseWanted({ tokenHash: f.hash, limit: 5, now: NOW })).videos).toEqual([
      ID,
    ]);
    const leased = (await store().getVideo(ID))?.queue;
    expect(leased?.leasedUntil).toBeGreaterThan(NOW);
    await openBreaker();
    expect(await store().force(ID, NOW + 5, FORCE_LIMITS)).toEqual({
      kind: "queued",
      why: "breaker",
    });
    const after = (await store().getVideo(ID))?.queue;
    expect(after?.origin).toBe("admin");
    expect(after?.leasedUntil).toBe(leased?.leasedUntil);
    expect(after?.notBefore).toBe(leased?.notBefore);
    // Nobody else is handed it while the fetcher holds it.
    const g = await newToken("fetcher2", "fetcher");
    expect(
      (await store().leaseWanted({ tokenHash: g.hash, limit: 5, now: NOW + 6 })).videos,
    ).not.toContain(ID);
  });

  it("turns an existing queue row into an admin row when it goes ahead too", async () => {
    await store().enqueueWanted([ID], "feed", 0, NOW);
    expect(await store().force(ID, NOW + 5, FORCE_LIMITS)).toEqual({ kind: "go" });
    expect((await store().getVideo(ID))?.queue?.origin).toBe("admin");
  });

  it("never touches the community or eligibility checks: it stores no verdict by itself", async () => {
    await store().force(ID, NOW, FORCE_LIMITS);
    expect((await store().getVideo(ID))?.current).toMatchObject({ status: "pending" });
    expect(await runRows(ID)).toEqual([]);
  });
});

describe("closing the breaker by hand", () => {
  it("ends the wait, keeps the streak, and is a no-op on a closed breaker", async () => {
    expect(await store().closeBreaker(NOW)).toBe(false);
    await openBreaker();
    expect((await store().stats(NOW + 5)).breaker).toEqual({
      open: true,
      until: NOW + 10 * MIN,
      consecutive: 1,
    });
    expect(await store().closeBreaker(NOW + 5)).toBe(true);
    expect((await store().stats(NOW + 5)).breaker).toEqual({
      open: false,
      until: NOW + 5,
      consecutive: 1,
    });
    expect(await store().closeBreaker(NOW + 6)).toBe(false);
  });

  it("lets the server read again, one video at a time until a read succeeds", async () => {
    await openBreaker();
    await store().enqueueWanted([vid(1), vid(2)], "ondemand", 0, NOW);
    expect(await store().force(vid(9), NOW + 5, FORCE_LIMITS)).toMatchObject({ kind: "queued" });
    await store().closeBreaker(NOW + 5);
    expect(await store().force(vid(8), NOW + 6, FORCE_LIMITS)).toEqual({ kind: "go" });
    expect(await store().serverBatch(NOW + 6, 5, FORCE_LIMITS)).toEqual([vid(9)]);
  });

  it("backs off for twice as long when the read straight after is blocked too", async () => {
    await openBreaker();
    await store().closeBreaker(NOW + 5);
    await store().finish({
      videoId: vid(1),
      outcome: { kind: "blocked" },
      now: NOW + 10,
      promptVersion: 3,
    });
    expect((await store().stats(NOW + 10)).breaker).toEqual({
      open: true,
      until: NOW + 10 + 20 * MIN,
      consecutive: 2,
    });
  });
});

describe("force: a full queue", () => {
  it("makes room by dropping the oldest look-ahead row, and never grows past the limit", async () => {
    await openBreaker(); // leaves one on-demand row
    await store().enqueueWanted([vid(1)], "feed", 0, NOW + 1, 3);
    await store().enqueueWanted([vid(2)], "push", 0, NOW + 2, 3);
    expect(await store().force(vid(9), NOW + 5, { ...FORCE_LIMITS, wantedMax: 3 })).toEqual({
      kind: "queued",
      why: "breaker",
    });
    const { queue, total } = await store().listQueue(10);
    expect(total).toBe(3);
    expect(queue.map((q) => q.videoId)).toEqual([vid(9), BLOCKED, vid(2)]);
  });

  it("says full, to try again in a minute, keeping the stored answer, when every row was asked for", async () => {
    await generate(vid(5), ok("Kept title"));
    await openBreaker();
    await store().enqueueWanted([vid(3)], "ondemand", 0, NOW + 1, 2);
    expect(await store().force(vid(5), NOW + 5, { ...FORCE_LIMITS, wantedMax: 2 })).toEqual({
      kind: "full",
      retryAfterSec: 60,
    });
    expect((await store().getVideo(vid(5)))?.current).toMatchObject({ title: "Kept title" });
    expect((await store().listQueue(10)).queue.map((q) => q.videoId)).toEqual([BLOCKED, vid(3)]);
  });

  it("turns a row that is already queued into an admin row even when the queue is full", async () => {
    await openBreaker();
    await store().enqueueWanted([vid(3)], "ondemand", 0, NOW + 1, 2);
    expect(await store().force(vid(3), NOW + 5, { ...FORCE_LIMITS, wantedMax: 2 })).toEqual({
      kind: "queued",
      why: "breaker",
    });
    expect((await store().listQueue(10)).queue.map((q) => [q.videoId, q.origin])).toEqual([
      [vid(3), "admin"],
      [BLOCKED, "ondemand"],
    ]);
  });
});

describe("force: queued, then supplied by a fetcher", () => {
  const ID = vid(1);

  it("answers go (not cached) to the fetcher, then stores the new answer and an admin supplied run", async () => {
    await generate(ID, ok("Old stored title"));
    await openBreaker();
    expect(await store().force(ID, NOW + 5, FORCE_LIMITS)).toEqual({
      kind: "queued",
      why: "breaker",
    });

    const f = await newToken("home", "fetcher");
    expect(await store().leaseWanted({ tokenHash: f.hash, limit: 5, now: NOW + 6 })).toEqual({
      auth: "ok",
      videos: [ID, BLOCKED],
    });
    const begun = await store().beginSupply({
      tokenHash: f.hash,
      videoId: ID,
      now: NOW + 7,
      publicMode: false,
      limits: LIMITS,
    });
    expect(begun).toEqual({ kind: "go", role: "fetcher" });

    const answer = await store().finish({
      videoId: ID,
      outcome: ok("Brand new title"),
      now: NOW + 8,
      promptVersion: 3,
      source: "supplied",
      run: runRec(),
    });
    expect(answer).toEqual({ status: "ok", title: "Brand new title" });
    expect(await store().peek(ID, NOW + 8)).toEqual({ status: "ok", title: "Brand new title" });
    const runs = await runRows(ID);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({
      origin: "admin",
      source: "supplied",
      title: "Brand new title",
    });
    expect((await store().getVideo(ID))?.queue).toBeNull();
    expect((await store().stats(NOW + 8)).today.supplied).toEqual({ supplier: 0, fetcher: 1 });
  });

  it("would have answered cached to the fetcher without the force", async () => {
    await generate(ID, ok("Old stored title"));
    await sqlRows(
      `INSERT INTO wanted (video_id, origin, not_before, leased_until, attempts, created_at)
       VALUES (?, 'feed', 0, 0, 0, ?)`,
      ID,
      NOW,
    );
    const f = await newToken("home", "fetcher");
    const begun = await store().beginSupply({
      tokenHash: f.hash,
      videoId: ID,
      now: NOW + 7,
      publicMode: false,
      limits: LIMITS,
    });
    expect(begun.kind).toBe("cached");
  });
});

// ------------------------------------------------------------------ queue

describe("wanted queue with admin rows", () => {
  const LEASE_LIMITS = { ytFetchPerMin: 1000, dailyGenBudget: 100_000, dailyHaikuUsdCap: 3 };

  /** feed oldest, then push, on-demand, then two admin rows, the later-created first in the list. */
  async function mixed(): Promise<void> {
    await store().enqueueWanted([vid(1)], "feed", 0, NOW);
    await store().enqueueWanted([vid(2)], "push", 0, NOW + 1);
    await store().enqueueWanted([vid(3)], "ondemand", 0, NOW + 2);
    await store().enqueueWanted([vid(5)], "admin", 0, NOW + 3);
    await store().enqueueWanted([vid(4)], "admin", 0, NOW + 3);
    await store().enqueueWanted([vid(6)], "ondemand", 0, NOW + 4);
  }
  const ORDER = [vid(4), vid(5), vid(3), vid(6), vid(1), vid(2)];

  it("lists admin first, then on-demand, then the rest, oldest first and by id within a tick", async () => {
    await mixed();
    const { queue, total } = await store().listQueue(50);
    expect(total).toBe(6);
    expect(queue.map((q) => q.videoId)).toEqual(ORDER);
    expect(queue.map((q) => q.origin)).toEqual([
      "admin",
      "admin",
      "ondemand",
      "ondemand",
      "feed",
      "push",
    ]);
  });

  it("hands videos to a fetcher in that order", async () => {
    await mixed();
    const f = await newToken("home", "fetcher");
    const got = await store().leaseWanted({ tokenHash: f.hash, limit: 20, now: NOW + 100 });
    expect(got.videos).toEqual(ORDER);
  });

  it("hands one at a time in that order too", async () => {
    await mixed();
    const f = await newToken("home", "fetcher");
    const first = await store().leaseWanted({ tokenHash: f.hash, limit: 2, now: NOW + 100 });
    expect(first.videos).toEqual(ORDER.slice(0, 2));
    const second = await store().leaseWanted({ tokenHash: f.hash, limit: 2, now: NOW + 100 });
    expect(second.videos).toEqual(ORDER.slice(2, 4));
  });

  it("gives the server's own tick the same order", async () => {
    await mixed();
    expect(await store().serverBatch(NOW + 100, 20, LEASE_LIMITS)).toEqual(ORDER);
  });

  it("counts admin rows in stats", async () => {
    await mixed();
    expect((await store().stats(NOW)).wanted).toEqual({
      admin: 2,
      ondemand: 2,
      push: 1,
      feed: 1,
      leased: 0,
    });
  });

  it("limits the list and still reports the whole size", async () => {
    await mixed();
    const out = await store().listQueue(2);
    expect(out.queue.map((q) => q.videoId)).toEqual(ORDER.slice(0, 2));
    expect(out.total).toBe(6);
    expect((await store().listQueue(0)).queue.length).toBeGreaterThan(0);
    expect((await store().listQueue(-3)).queue).toHaveLength(1);
    expect(await store().listQueue(1000)).toMatchObject({ total: 6 });
  });

  it("describes a row with its times and attempts", async () => {
    await store().enqueueWanted([vid(1)], "admin", NOW + 50, NOW);
    expect((await store().listQueue(5)).queue).toEqual([
      {
        videoId: vid(1),
        origin: "admin",
        notBefore: NOW + 50,
        leasedUntil: 0,
        attempts: 0,
        createdAt: NOW,
      },
    ]);
  });

  it("makes room for an admin row by evicting the oldest push or feed row, like on demand", async () => {
    await store().enqueueWanted([vid(1)], "feed", 0, NOW, 3);
    await store().enqueueWanted([vid(2)], "push", 0, NOW + 1, 3);
    await store().enqueueWanted([vid(3)], "ondemand", 0, NOW + 2, 3);
    expect(await store().enqueueWanted([vid(4)], "admin", 0, NOW + 3, 3)).toBe(1);
    expect((await store().listQueue(10)).queue.map((q) => q.videoId)).toEqual([
      vid(4),
      vid(3),
      vid(2),
    ]);
    expect(await store().enqueueWanted([vid(5)], "ondemand", 0, NOW + 4, 3)).toBe(1);
    expect((await store().listQueue(10)).queue.map((q) => q.videoId)).toEqual([
      vid(4),
      vid(3),
      vid(5),
    ]);
  });

  it("never evicts an admin row, and adds nothing when only admin and on-demand rows are left", async () => {
    await store().enqueueWanted([vid(1)], "admin", 0, NOW, 2);
    await store().enqueueWanted([vid(2)], "ondemand", 0, NOW + 1, 2);
    expect(await store().enqueueWanted([vid(3)], "admin", 0, NOW + 2, 2)).toBe(0);
    expect(await store().enqueueWanted([vid(4)], "ondemand", 0, NOW + 2, 2)).toBe(0);
    expect(await store().enqueueWanted([vid(5)], "feed", 0, NOW + 2, 2)).toBe(0);
    expect((await store().listQueue(10)).queue.map((q) => q.videoId)).toEqual([vid(1), vid(2)]);
  });

  it("does not let an on-demand or feed row evict an admin row", async () => {
    await store().enqueueWanted([vid(1)], "admin", 0, NOW, 2);
    await store().enqueueWanted([vid(2)], "feed", 0, NOW + 1, 2);
    expect(await store().enqueueWanted([vid(3)], "ondemand", 0, NOW + 2, 2)).toBe(1);
    expect((await store().listQueue(10)).queue.map((q) => q.videoId)).toEqual([vid(1), vid(3)]);
    expect(await store().enqueueWanted([vid(4)], "push", 0, NOW + 3, 2)).toBe(0);
  });
});

describe("a finish that leaves a row waiting, by origin", () => {
  const ID = vid(1);

  it.each(["admin", "ondemand"] as WantedOrigin[])(
    "does not keep a %s row waiting for captions",
    async (origin) => {
      await store().enqueueWanted([ID], origin, 0, NOW);
      await store().finish({
        videoId: ID,
        outcome: none("no_transcript", 900, "no_track"),
        now: NOW,
        promptVersion: 3,
      });
      expect((await store().getVideo(ID))?.queue).toBeNull();
      expect((await store().getVideo(ID))?.current).toMatchObject({
        status: "none",
        reason: "no_transcript",
      });
    },
  );

  it.each(["push", "feed"] as WantedOrigin[])(
    "keeps a %s row waiting for captions, due after the retry time",
    async (origin) => {
      await store().enqueueWanted([ID], origin, 0, NOW);
      await store().finish({
        videoId: ID,
        outcome: none("no_transcript", 900, "no_track"),
        now: NOW,
        promptVersion: 3,
      });
      const queue = (await store().getVideo(ID))?.queue;
      expect(queue).toMatchObject({ origin, leasedUntil: 0 });
      expect(queue?.notBefore).toBeGreaterThanOrEqual(NOW + 900);
    },
  );

  it("queues a blocked admin run as an admin row, and a plain blocked run as on demand", async () => {
    await store().finish({
      videoId: ID,
      outcome: { kind: "blocked" },
      now: NOW,
      promptVersion: 3,
      origin: "admin",
    });
    await store().finish({
      videoId: vid(2),
      outcome: { kind: "blocked" },
      now: NOW + 1,
      promptVersion: 3,
    });
    expect((await store().getVideo(ID))?.queue).toMatchObject({ origin: "admin", leasedUntil: 0 });
    expect((await store().getVideo(vid(2)))?.queue?.origin).toBe("ondemand");
  });

  it("keeps a forced video's admin row when the run it started is blocked", async () => {
    await store().force(ID, NOW, FORCE_LIMITS);
    const answer = await store().finish({
      videoId: ID,
      outcome: { kind: "blocked" },
      now: NOW + 1,
      promptVersion: 3,
      origin: "admin",
    });
    expect(answer.status).toBe("need");
    const detail = await store().getVideo(ID);
    expect(detail?.queue?.origin).toBe("admin");
    expect(detail?.current).toBeNull();
  });
});

// ------------------------------------------------------------------ stats

describe("stats additions", () => {
  async function supply(role: "supplier" | "fetcher", videoId: string, now: number) {
    const t = await newToken(`t-${videoId}`, role);
    await store().enqueueWanted([videoId], "feed", 0, now);
    const begun = await store().beginSupply({
      tokenHash: t.hash,
      videoId,
      now,
      publicMode: false,
      limits: LIMITS,
    });
    expect(begun).toEqual({ kind: "go", role });
  }

  it("counts supplied reads per role, per UTC day, for today and yesterday", async () => {
    await supply("supplier", vid(1), NOW);
    await supply("fetcher", vid(2), NOW);
    await supply("fetcher", vid(3), NOW);
    await supply("supplier", vid(4), NOW - DAY);
    const stats = await store().stats(NOW);
    expect(stats.today.supplied).toEqual({ supplier: 1, fetcher: 2 });
    expect(stats.yesterday.supplied).toEqual({ supplier: 1, fetcher: 0 });
    // A supplied read is also a generation of the day.
    expect(stats.today.generations).toBe(3);
    expect(stats.yesterday.generations).toBe(1);
  });

  it("does not count a refused supply", async () => {
    const reader = await newToken("reader", "reader");
    await store().enqueueWanted([vid(1)], "feed", 0, NOW);
    const out = await store().beginSupply({
      tokenHash: reader.hash,
      videoId: vid(1),
      now: NOW,
      publicMode: false,
      limits: LIMITS,
    });
    expect(out.kind).toBe("forbidden");
    expect((await store().stats(NOW)).today.supplied).toEqual({ supplier: 0, fetcher: 0 });
  });

  it("counts yesterday's generations and reads", async () => {
    await generate(vid(1), ok(), runRec(), NOW - DAY);
    const t = await newToken("r", "reader");
    await store().lookup({
      tokenHash: t.hash,
      prefix: "abcd",
      now: NOW - DAY,
      publicMode: false,
      readsPerMin: 9,
    });
    const stats = await store().stats(NOW);
    expect(stats.yesterday).toMatchObject({ generations: 1, reads: 1 });
    expect(stats.today).toMatchObject({ generations: 0, reads: 0 });
  });

  it("reports no failing Google accounts and a zero oldest-ok time when none is connected", async () => {
    expect((await store().stats(NOW)).precompute).toMatchObject({
      googleTokens: 0,
      googleFailing: 0,
      googleOldestOkAt: 0,
    });
  });

  it("counts Google accounts whose last pull failed, and reports the oldest good pull", async () => {
    const hour = (n: number) => NOW - (NOW % HOUR) + n * HOUR;
    await store().saveGoogleToken({ id: "g1", enc: "e", manageHash: "m1", now: hour(-50) });
    await store().saveGoogleToken({ id: "g2", enc: "e", manageHash: "m2", now: hour(-2) });
    await store().markGooglePulled("g1", hour(-30), false);
    const stats = await store().stats(NOW);
    expect(stats.precompute.googleTokens).toBe(2);
    expect(stats.precompute.googleFailing).toBe(1);
    expect(stats.precompute.googleOldestOkAt).toBe(hour(-50));

    await store().markGooglePulled("g1", hour(-1), true);
    const healed = await store().stats(NOW);
    expect(healed.precompute.googleFailing).toBe(0);
    expect(healed.precompute.googleOldestOkAt).toBe(hour(-2));
  });
});

// ------------------------------------------------------------------ listVideos

describe("listVideos", () => {
  /** Ten videos, one every ten seconds, each with a run. */
  async function ten(): Promise<void> {
    for (let i = 1; i <= 10; i++) {
      await generate(
        vid(i),
        i % 3 === 0 ? none("declined", 30 * DAY, "music") : ok(`Title number ${i}`),
        runRec({
          video: {
            title: `Original ${i}`,
            channel: i % 2 === 0 ? "Even Channel" : "Odd Channel",
            channelId: "UC1",
            lengthSeconds: 100 + i,
            viewCount: 10 * i,
          },
        }),
        NOW + i * 10,
      );
    }
  }

  it("is empty on an empty store", async () => {
    expect(await store().listVideos({ limit: 50 })).toEqual({ videos: [], total: 0, next: null });
  });

  it("lists stored answers newest first, each with its latest run", async () => {
    await ten();
    const out = await store().listVideos({ limit: 50 });
    expect(out.total).toBe(10);
    expect(out.next).toBeNull();
    expect(out.videos.map((v) => v.videoId)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(vid));
    const first = out.videos[0];
    expect(first).toMatchObject({
      videoId: vid(10),
      status: "ok",
      title: "Title number 10",
      reason: null,
      language: "en",
      provider: "workers-ai",
      model: "m1",
      track: "asr",
      source: "server",
      createdAt: NOW + 100,
      updatedAt: NOW + 100,
      run: {
        at: NOW + 100,
        origin: "ondemand",
        originalTitle: "Original 10",
        channel: "Even Channel",
        lengthSeconds: 110,
        inputTokens: 700,
        outputTokens: 14,
        costUsd: null,
        msTotal: 1500,
        msLlm: 1000,
        llmAttempts: 1,
        transcriptChars: 480,
        sampled: false,
      },
    });
    expect(out.videos[7]).toMatchObject({
      videoId: vid(3),
      status: "none",
      title: null,
      reason: "declined",
      detail: "music",
    });
  });

  it("pages with the cursor, without gaps or repeats, and reports the total on every page", async () => {
    await ten();
    const seen: string[] = [];
    let before: string | null = null;
    let pages = 0;
    do {
      const page = await store().listVideos({ limit: 4, before });
      expect(page.total).toBe(10);
      expect(page.videos.length).toBeLessThanOrEqual(4);
      seen.push(...page.videos.map((v) => v.videoId));
      before = page.next;
      pages++;
    } while (before !== null && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(vid));
  });

  it("has no next cursor when the last page is exactly full", async () => {
    await ten();
    const page = await store().listVideos({ limit: 10 });
    expect(page.next).toBeNull();
    const nine = await store().listVideos({ limit: 9 });
    expect(nine.next).not.toBeNull();
    expect((await store().listVideos({ limit: 9, before: nine.next })).videos).toHaveLength(1);
  });

  it("breaks a tie in update time by video id, newest id first, across a page boundary", async () => {
    for (const i of [1, 2, 3, 4, 5]) await generate(vid(i), ok(`T${i}`), null, NOW);
    const first = await store().listVideos({ limit: 2 });
    expect(first.videos.map((v) => v.videoId)).toEqual([vid(5), vid(4)]);
    const second = await store().listVideos({ limit: 2, before: first.next });
    expect(second.videos.map((v) => v.videoId)).toEqual([vid(3), vid(2)]);
    const third = await store().listVideos({ limit: 2, before: second.next });
    expect(third.videos.map((v) => v.videoId)).toEqual([vid(1)]);
    expect(third.next).toBeNull();
  });

  it("filters by status, reason and source, alone and together", async () => {
    await ten();
    await store().finish({
      videoId: vid(11),
      outcome: ok("Supplied one"),
      now: NOW + 500,
      promptVersion: 3,
      source: "supplied",
    });
    await generate(vid(12), none("no_transcript", 900, "no_track"), runRec(), NOW + 510);
    await store().begin(beginArgs(vid(13), { now: NOW + 520 }));

    const ids = async (args: Record<string, string>) =>
      (await store().listVideos({ limit: 50, ...args })).videos.map((v) => v.videoId);
    expect(await ids({ status: "ok" })).toEqual([vid(11), ...[10, 8, 7, 5, 4, 2, 1].map(vid)]);
    expect(await ids({ status: "pending" })).toEqual([vid(13)]);
    expect(await ids({ status: "none" })).toEqual([vid(12), vid(9), vid(6), vid(3)]);
    expect(await ids({ status: "none", reason: "declined" })).toEqual([vid(9), vid(6), vid(3)]);
    expect(await ids({ reason: "no_transcript" })).toEqual([vid(12)]);
    expect(await ids({ source: "supplied" })).toEqual([vid(11)]);
    expect(await ids({ status: "ok", source: "supplied" })).toEqual([vid(11)]);
    expect(await ids({ status: "none", source: "supplied" })).toEqual([]);
    // Unknown values are ignored rather than matching nothing.
    expect((await ids({ status: "bogus", source: "nowhere" })).length).toBe(13);
    expect((await store().listVideos({ limit: 50, status: "ok" })).total).toBe(8);
  });

  it("searches by exact video id, and by part of the AI title, original title or channel, ignoring case", async () => {
    await ten();
    const ids = async (q: string) =>
      (await store().listVideos({ limit: 50, q })).videos.map((v) => v.videoId);
    expect(await ids(vid(4))).toEqual([vid(4)]);
    expect(await ids(vid(4).slice(0, 10))).toEqual([]);
    expect(await ids("NUMBER 7")).toEqual([vid(7)]);
    expect(await ids("original 10")).toEqual([vid(10)]);
    expect(await ids("even chan")).toEqual([10, 8, 6, 4, 2].map(vid));
    expect(await ids("ODD")).toEqual([9, 7, 5, 3, 1].map(vid));
    expect(await ids("  Number 2  ")).toEqual([vid(2)]);
    expect(await ids("nothing like this")).toEqual([]);
    expect(await ids("")).toHaveLength(10);
    expect((await store().listVideos({ limit: 2, q: "channel" })).total).toBe(10);
  });

  it("ignores case for plain letters only: an accented letter must be typed as stored", async () => {
    // SQLite's LIKE folds A to Z and nothing else.
    await generate(vid(1), ok("\u00dcber uns"), runRec(), NOW);
    const ids = async (q: string) =>
      (await store().listVideos({ limit: 5, q })).videos.map((v) => v.videoId);
    expect(await ids("\u00dcBER UNS")).toEqual([vid(1)]);
    expect(await ids("\u00fcber")).toEqual([]);
  });

  it("treats % _ and backslash in a search literally", async () => {
    await generate(vid(1), ok("100% sure"), runRec(), NOW + 1);
    await generate(vid(2), ok("100x sure"), runRec(), NOW + 2);
    await generate(vid(3), ok("snake_case"), runRec(), NOW + 3);
    await generate(vid(4), ok("snakeXcase"), runRec(), NOW + 4);
    await generate(vid(5), ok("back\\slash"), runRec(), NOW + 5);
    await generate(vid(6), ok("backXslash"), runRec(), NOW + 6);
    const ids = async (q: string) =>
      (await store().listVideos({ limit: 50, q })).videos.map((v) => v.videoId);
    expect(await ids("100%")).toEqual([vid(1)]);
    expect(await ids("%")).toEqual([vid(1)]);
    expect(await ids("e_c")).toEqual([vid(3)]);
    expect(await ids("_")).toEqual([vid(3)]);
    expect(await ids("\\")).toEqual([vid(5)]);
    expect(await ids("100_")).toEqual([]);
  });

  it("finds a video by the original title or channel of its latest run only", async () => {
    await generate(vid(1), ok("Same"), runRec(), NOW);
    await finishRun(
      vid(1),
      ok("Same"),
      runRec({
        video: {
          title: "Renamed",
          channel: "New Channel",
          channelId: "UC9",
          lengthSeconds: 1,
          viewCount: 1,
        },
      }),
      { now: NOW + 5 },
    );
    const q = async (text: string) =>
      (await store().listVideos({ limit: 5, q: text })).videos.map((v) => v.videoId);
    expect(await q("Renamed")).toEqual([vid(1)]);
    expect(await q("Original Title")).toEqual([]);
    expect(await q("New Channel")).toEqual([vid(1)]);
  });

  it("shows the latest run when a video has several, and run null when it has none", async () => {
    await generate(vid(1), ok("T"), runRec({ msTotal: 111 }), NOW);
    await finishRun(vid(1), ok("T"), runRec({ msTotal: 222 }), { now: NOW + 5, origin: "admin" });
    await generate(vid(2), ok("No run"), null, NOW + 10);
    const out = await store().listVideos({ limit: 5 });
    expect(out.videos.map((v) => v.videoId)).toEqual([vid(2), vid(1)]);
    expect(out.videos[0]?.run).toBeNull();
    expect(out.videos[1]?.run).toMatchObject({ msTotal: 222, origin: "admin", at: NOW + 5 });
    // The list holds one row per video, not per run.
    expect(out.total).toBe(2);
  });

  it("lists a pending video, with the run it had before", async () => {
    await generate(vid(1), ok("T"));
    await store().force(vid(1), NOW + 5, FORCE_LIMITS);
    const out = await store().listVideos({ limit: 5 });
    expect(out.videos[0]).toMatchObject({ videoId: vid(1), status: "pending", title: null });
    expect(out.videos[0]?.run).not.toBeNull();
  });

  it("clamps the page size, and ignores a cursor that is not one", async () => {
    await ten();
    expect((await store().listVideos({ limit: 1000 })).videos).toHaveLength(10);
    expect((await store().listVideos({ limit: -4 })).videos).toHaveLength(1);
    expect((await store().listVideos({ limit: Number.NaN })).videos).toHaveLength(10);
    expect((await store().listVideos({ limit: 3, before: "garbage" })).videos[0]?.videoId).toBe(
      vid(10),
    );
    expect((await store().listVideos({ limit: 3, before: "1.2" })).videos).toHaveLength(3);
  });

  it("does not return a transcript, a token or anything beyond the row summary", async () => {
    await ten();
    const text = JSON.stringify(await store().listVideos({ limit: 50 }));
    expect(text).not.toContain("hello there");
    expect(text).not.toContain("steps");
  });
});

// ------------------------------------------------------------------ getVideo

describe("getVideo", () => {
  it("is null for a video nothing is known about", async () => {
    expect(await store().getVideo(vid(1))).toBeNull();
  });

  it("describes the answer, the queue row and a full run", async () => {
    await generate(vid(1), ok("Shown"));
    await store().enqueueWanted([vid(1)], "feed", NOW + 5000, NOW);
    const detail = await store().getVideo(vid(1));
    expect(detail?.videoId).toBe(vid(1));
    expect(detail?.current).toMatchObject({
      status: "ok",
      title: "Shown",
      source: "server",
      attempts: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    // enqueue skips a video that already has an answer, so there is no queue row yet
    expect(detail?.queue).toBeNull();
    expect(detail?.runs).toEqual([
      {
        id: expect.any(Number),
        at: NOW,
        origin: "ondemand",
        source: "server",
        outcome: "ok",
        reason: null,
        detail: null,
        title: "Shown",
        community: "no",
        promptVersion: 3,
        video: {
          title: "Original Title",
          channel: "A Channel",
          channelId: "UC123",
          lengthSeconds: 600,
          viewCount: 1000,
        },
        transcript: {
          text: "hello there ".repeat(40),
          chars: 480,
          speechChars: 480,
          sampled: false,
          language: "en",
          track: "asr",
        },
        llm: {
          provider: "workers-ai",
          model: "m1",
          attempts: 1,
          inputTokens: 700,
          outputTokens: 14,
          costUsd: null,
          steps: [STEP],
        },
        ms: { total: 1500, read: 400, llm: 1000 },
      },
    ]);
  });

  it("knows a video that is only queued, and one that only has runs", async () => {
    await store().enqueueWanted([vid(1)], "push", NOW + 10, NOW);
    expect(await store().getVideo(vid(1))).toEqual({
      videoId: vid(1),
      current: null,
      queue: { origin: "push", notBefore: NOW + 10, leasedUntil: 0, attempts: 0, createdAt: NOW },
      runs: [],
    });
    await sqlRows(
      "INSERT INTO runs (video_id, at, origin, source, outcome) VALUES (?, ?, 'admin', 'server', 'ok')",
      vid(2),
      NOW,
    );
    const only = await store().getVideo(vid(2));
    expect(only?.current).toBeNull();
    expect(only?.queue).toBeNull();
    expect(only?.runs).toHaveLength(1);
  });

  it("has no video and no transcript for a run that kept none, and no llm for a run without one", async () => {
    await generate(
      vid(1),
      none("ineligible", 7 * DAY, "unlisted"),
      runRec({ llm: undefined, msLlm: undefined }),
    );
    const [run] = (await store().getVideo(vid(1)))?.runs ?? [];
    expect(run).toMatchObject({
      outcome: "none",
      reason: "ineligible",
      video: null,
      transcript: null,
      llm: null,
      ms: { total: 1500, read: 400, llm: null },
    });
  });

  it("has the video and a null transcript for a run with captions missing", async () => {
    await generate(
      vid(1),
      none("no_transcript", 900, "empty_track"),
      runRec({ transcript: undefined, llm: undefined, msLlm: undefined }),
    );
    const [run] = (await store().getVideo(vid(1)))?.runs ?? [];
    expect(run?.video?.title).toBe("Original Title");
    expect(run?.transcript).toBeNull();
  });

  it("returns the newest 20 runs, newest first", async () => {
    for (let i = 0; i < 25; i++) {
      await finishRun(vid(1), ok(`Run ${i}`), runRec(), { now: NOW + i });
    }
    const runs = (await store().getVideo(vid(1)))?.runs ?? [];
    expect(runs).toHaveLength(20);
    expect(runs.map((r) => r.title)).toEqual(Array.from({ length: 20 }, (_, k) => `Run ${24 - k}`));
    expect(runs[0]?.at).toBe(NOW + 24);
  });

  it("parses the steps, and returns an empty list when they cannot be read", async () => {
    await generate(vid(1), ok());
    await generate(vid(2), ok());
    await sqlRows("UPDATE runs SET steps = 'not json' WHERE video_id = ?", vid(1));
    await sqlRows("UPDATE runs SET steps = '{\"a\":1}' WHERE video_id = ?", vid(2));
    expect((await store().getVideo(vid(1)))?.runs[0]?.llm?.steps).toEqual([]);
    expect((await store().getVideo(vid(2)))?.runs[0]?.llm?.steps).toEqual([]);
  });

  it("shows an error run as outcome error", async () => {
    await generate(vid(1), { kind: "error", message: "socket closed" });
    expect((await store().getVideo(vid(1)))?.runs[0]).toMatchObject({
      outcome: "error",
      reason: "failed",
      detail: "socket closed",
    });
  });
});

// ------------------------------------------------------------------ usage

describe("usage", () => {
  const timed = (msTotal: number, msLlm: number, over: Partial<RunRecord["llm"]> = {}) =>
    runRec({
      msTotal,
      msLlm,
      llm: {
        provider: "workers-ai",
        model: "m1",
        attempts: 1,
        inputTokens: 100,
        outputTokens: 10,
        ...over,
      },
    });

  it("is empty with no runs", async () => {
    expect(await store().usage(NOW, 14)).toEqual({ days: [], models: [] });
  });

  it("counts runs, outcomes, supplied runs and tokens by UTC day, newest day first", async () => {
    await finishRun(vid(1), ok(), timed(1000, 600), { now: NOW });
    await finishRun(vid(2), none("declined", 30 * DAY, "music"), timed(900, 500), { now: NOW + 1 });
    await finishRun(vid(3), { kind: "error", message: "x" }, timed(300, 0), { now: NOW + 2 });
    await finishRun(vid(4), ok(), timed(2000, 1200), { now: NOW + 3, source: "supplied" });
    await finishRun(vid(5), ok(), timed(1000, 600), { now: NOW - DAY });
    const usage = await store().usage(NOW, 14);
    expect(usage.days).toHaveLength(2);
    expect(usage.days[0]).toMatchObject({
      day: DAY_START,
      runs: 4,
      ok: 2,
      none: 1,
      errors: 1,
      supplied: 1,
      inputTokens: 400,
      outputTokens: 40,
    });
    expect(usage.days[1]).toMatchObject({
      day: DAY_START - DAY,
      runs: 1,
      ok: 1,
      none: 0,
      errors: 0,
      supplied: 0,
      inputTokens: 100,
    });
  });

  it("takes timings from the runs that produced a title only", async () => {
    // Five ok runs 100..500 ms; a slow decline and a slow error must not count.
    for (let i = 1; i <= 5; i++) {
      await finishRun(vid(i), ok(), timed(i * 100, i * 10), { now: NOW + i });
    }
    await finishRun(vid(6), none("declined", 60, "music"), timed(90_000, 80_000), { now: NOW + 6 });
    await finishRun(vid(7), { kind: "error", message: "x" }, timed(90_000, 80_000), {
      now: NOW + 7,
    });
    const [day] = (await store().usage(NOW, 14)).days;
    expect(day).toMatchObject({ runs: 7, msP50: 300, msP90: 500, llmMsP50: 30 });
  });

  it("takes the nearest rank: the ninth of ten values is the 90th percentile", async () => {
    for (let i = 1; i <= 10; i++) {
      await finishRun(vid(i), ok(), timed(i * 100, i * 10), { now: NOW + i });
    }
    const [day] = (await store().usage(NOW, 14)).days;
    expect(day).toMatchObject({ msP50: 500, msP90: 900, llmMsP50: 50 });
  });

  it("has null timings for a day with no title", async () => {
    await finishRun(vid(1), none("declined", 60, "music"), timed(900, 500), { now: NOW });
    const [day] = (await store().usage(NOW, 14)).days;
    expect(day).toMatchObject({ runs: 1, ok: 0, msP50: null, msP90: null, llmMsP50: null });
  });

  it("groups by provider and model, busiest first, with the median model time of titled runs", async () => {
    await finishRun(vid(1), ok(), timed(1, 100, { provider: "anthropic", model: "big" }), {
      now: NOW,
    });
    await finishRun(vid(2), ok(), timed(1, 300, { provider: "workers-ai", model: "m1" }), {
      now: NOW + 1,
    });
    await finishRun(vid(3), ok(), timed(1, 500, { provider: "workers-ai", model: "m1" }), {
      now: NOW + 2,
    });
    await finishRun(vid(4), ok(), timed(1, 900, { provider: "workers-ai", model: "m1" }), {
      now: NOW + 3,
    });
    await finishRun(
      vid(5),
      none("declined", 60, "x"),
      timed(1, 7000, { provider: "workers-ai", model: "m1" }),
      { now: NOW + 4 },
    );
    await finishRun(vid(6), ok(), runRec({ llm: undefined, msLlm: undefined }), { now: NOW + 5 });
    const { models } = await store().usage(NOW, 14);
    expect(models).toEqual([
      {
        provider: "workers-ai",
        model: "m1",
        runs: 4,
        calls: 4,
        ok: 3,
        inputTokens: 400,
        outputTokens: 40,
        costUsd: null,
        llmMsP50: 500,
      },
      {
        provider: "anthropic",
        model: "big",
        runs: 1,
        calls: 1,
        ok: 1,
        inputTokens: 100,
        outputTokens: 10,
        costUsd: null,
        llmMsP50: 100,
      },
    ]);
  });

  it("credits each call to the model that made it when a run fell back to a second model", async () => {
    const call = (provider: string, model: string, round: number, result: LlmStep["result"]) => ({
      ...STEP,
      provider,
      model,
      round,
      result,
      inputTokens: provider === "anthropic" ? 3000 : 2000,
      outputTokens: provider === "anthropic" ? 40 : 20,
    });
    const steps = [
      call("anthropic", "big", 1, "invalid"),
      call("anthropic", "big", 2, "invalid"),
      call("workers-ai", "m1", 1, "invalid"),
      call("workers-ai", "m1", 2, "ok"),
    ];
    // The run itself is recorded under the model that answered last, with the whole total.
    await finishRun(
      vid(1),
      ok(),
      timed(1, 700, { attempts: 4, inputTokens: 10_000, outputTokens: 120, steps }),
      { now: NOW },
    );
    // Steps that cannot be read count as one call of the run's own model.
    await finishRun(vid(2), ok(), timed(1, 300), { now: NOW + 1 });
    await sqlRows("UPDATE runs SET steps = '{not json' WHERE video_id = ?", vid(2));
    const { models, days } = await store().usage(NOW, 14);
    expect(models).toEqual([
      {
        provider: "workers-ai",
        model: "m1",
        runs: 2,
        calls: 3,
        ok: 2,
        inputTokens: 4100,
        outputTokens: 50,
        costUsd: null,
        llmMsP50: 300,
      },
      {
        provider: "anthropic",
        model: "big",
        runs: 1,
        calls: 2,
        ok: 0,
        inputTokens: 6000,
        outputTokens: 80,
        costUsd: null,
        llmMsP50: null,
      },
    ]);
    // The day's totals are the runs' own totals, whoever spent them.
    expect(days[0]).toMatchObject({ runs: 2, inputTokens: 10_100, outputTokens: 130 });
  });

  it("looks back the number of UTC days asked for, today included", async () => {
    for (let d = 0; d < 5; d++) {
      await finishRun(vid(d + 1), ok(), timed(1, 1), { now: NOW - d * DAY });
    }
    expect((await store().usage(NOW, 1)).days.map((d) => d.day)).toEqual([DAY_START]);
    expect((await store().usage(NOW, 3)).days).toHaveLength(3);
    expect((await store().usage(NOW, 5)).days).toHaveLength(5);
    expect((await store().usage(NOW, 500)).days).toHaveLength(5);
    expect((await store().usage(NOW, 0)).days).toHaveLength(5);
    expect((await store().usage(NOW, Number.NaN)).days).toHaveLength(5);
    expect((await store().usage(NOW, -2)).days).toHaveLength(1);
  });

  it("leaves out runs from before the window, from models too", async () => {
    await finishRun(vid(1), ok(), timed(1, 1, { model: "old" }), { now: NOW - 20 * DAY });
    await finishRun(vid(2), ok(), timed(1, 1, { model: "new" }), { now: NOW });
    const usage = await store().usage(NOW, 14);
    expect(usage.days).toHaveLength(1);
    expect(usage.models.map((m) => m.model)).toEqual(["new"]);
  });
});
