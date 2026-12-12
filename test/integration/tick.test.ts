import {
  createExecutionContext,
  reset,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runTick as exportedRunTick } from "../../src/index.ts";
import { runTick, TICK_BATCH } from "../../src/api/tick.ts";
import { createHandler } from "../../src/index.ts";
import { fakeLlm, fakeYouTube } from "../unit/core/fakes.ts";
import { env, harness, NOW, store } from "./helpers.ts";

const W1 = "w0000000001";
const W2 = "w0000000002";
const W3 = "w0000000003";

beforeEach(async () => {
  await reset();
});
afterEach(() => vi.restoreAllMocks());

describe("runTick", () => {
  it("is exported from the Worker entry for other scheduled work to extend", () => {
    expect(exportedRunTick).toBe(runTick);
  });

  it("does nothing when nothing is queued", async () => {
    const h = harness();
    await runTick(env, h.deps, NOW);
    expect(h.youtube.calls).toEqual([]);
  });

  it("reads queued videos itself, up to the batch size, and clears them from the queue", async () => {
    const h = harness();
    await store().enqueueWanted([W1, W2, W3], "feed", 0, NOW);
    await runTick(env, h.deps, NOW);
    expect(TICK_BATCH).toBe(2);
    expect(h.llm.requests).toHaveLength(TICK_BATCH);
    expect(h.youtube.calls.filter((c) => c === "player")).toHaveLength(TICK_BATCH);
    const stats = await store().stats(NOW);
    expect(stats.titles).toMatchObject({ ok: 2, pending: 0, source: { server: 2, supplied: 0 } });
    expect(stats.wanted.feed).toBe(1);
    expect(await store().peek(W1, NOW)).toEqual({ status: "ok", title: "A Fine Title" });
  });

  it("runs the next minute's batch on the next tick", async () => {
    const h = harness();
    await store().enqueueWanted([W1, W2, W3], "feed", 0, NOW);
    await runTick(env, h.deps, NOW);
    await runTick(env, h.deps, NOW + 60);
    expect((await store().stats(NOW)).wanted.feed).toBe(0);
    expect(h.llm.requests).toHaveLength(3);
  });

  it("answers with a none verdict like a request would, and clears an on-demand row", async () => {
    const h = harness({ youtube: fakeYouTube({ track: null }) });
    await store().enqueueWanted([W1], "ondemand", 0, NOW);
    await runTick(env, h.deps, NOW);
    expect(await store().peek(W1, NOW)).toMatchObject({ status: "none", reason: "no_transcript" });
    expect((await store().stats(NOW)).wanted.ondemand).toBe(0);
  });

  it("keeps a precompute video without captions queued for when they may exist", async () => {
    const h = harness({ youtube: fakeYouTube({ track: null }) });
    await store().enqueueWanted([W1], "feed", 0, NOW);
    await runTick(env, h.deps, NOW);
    const due = () =>
      runInDurableObject(store(), (_i, state) =>
        state.storage.sql.exec("SELECT not_before, leased_until FROM wanted").one(),
      );
    expect(await due()).toEqual({ not_before: NOW + 15 * 60, leased_until: 0 });
    expect(
      await store().serverBatch(NOW + 15 * 60 - 1, 2, {
        ytFetchPerMin: 6,
        dailyGenBudget: 99,
        dailyHaikuUsdCap: 3,
      }),
    ).toEqual([]);
    expect((await store().stats(NOW)).wanted.feed).toBe(1);
  });

  it("gives up on missing captions after five tries, for push and feed rows alike", async () => {
    for (const origin of ["push", "feed"] as const) {
      await reset();
      const youtube = fakeYouTube({ track: null });
      let clock = NOW;
      const h = harness({ youtube, now: () => clock * 1000 });
      await store().enqueueWanted([W1], origin, 0, NOW);
      let ticks = 0;
      while ((await store().stats(clock)).wanted[origin] > 0 && ticks < 12) {
        await runTick(env, h.deps, clock);
        clock += 24 * 3600 * 2;
        ticks++;
      }
      expect(ticks).toBe(5);
      expect(youtube.calls.filter((c) => c === "player")).toHaveLength(5);
    }
  });

  it("opens the breaker on a bot check, leaves the video queued, and hands the rest back", async () => {
    const youtube = fakeYouTube({ player: { kind: "bot_check" } });
    const h = harness({ youtube });
    await store().enqueueWanted([W1, W2], "feed", 0, NOW);
    await runTick(env, h.deps, NOW);
    expect(youtube.calls.filter((c) => c === "player")).toHaveLength(1);
    const stats = await store().stats(NOW);
    expect(stats.breaker).toEqual({ open: true, until: NOW + 600, consecutive: 1 });
    expect(stats.wanted).toEqual({ admin: 0, ondemand: 0, push: 0, feed: 2, leased: 0 });
    expect(stats.titles.pending).toBe(0);
  });

  it("does not run while the breaker is open, and resumes when it closes", async () => {
    const h = harness();
    const blocked = harness({ youtube: fakeYouTube({ player: { kind: "bot_check" } }) });
    await store().enqueueWanted([W1], "feed", 0, NOW);
    await runTick(env, blocked.deps, NOW);
    await runTick(env, h.deps, NOW + 60);
    expect(h.youtube.calls).toEqual([]);
    await runTick(env, h.deps, NOW + 600);
    expect(await store().peek(W1, NOW + 600)).toEqual({ status: "ok", title: "A Fine Title" });
  });

  it("probes with one video after a pause, then goes back to batches", async () => {
    const blocked = harness({ youtube: fakeYouTube({ player: { kind: "bot_check" } }) });
    const h = harness();
    await store().enqueueWanted([W1, W2, W3, "w0000000004", "w0000000005"], "feed", 0, NOW);
    await runTick(env, blocked.deps, NOW);
    expect((await store().stats(NOW)).breaker.consecutive).toBe(1);

    await runTick(env, h.deps, NOW + 600);
    expect(h.llm.requests).toHaveLength(1);
    expect((await store().stats(NOW + 600)).breaker.consecutive).toBe(0);
    await runTick(env, h.deps, NOW + 660);
    expect(h.llm.requests).toHaveLength(3);
  });

  it("stays half-open after a probe that is blocked again, with a longer pause", async () => {
    const youtube = fakeYouTube({ player: { kind: "bot_check" } });
    let clock = NOW;
    const blocked = harness({ youtube, now: () => clock * 1000 });
    await store().enqueueWanted([W1, W2], "feed", 0, NOW);
    await runTick(env, blocked.deps, clock);
    clock = NOW + 600;
    await runTick(env, blocked.deps, clock);
    expect(youtube.calls.filter((c) => c === "player")).toHaveLength(2);
    expect((await store().stats(clock)).breaker).toEqual({
      open: true,
      until: clock + 1200,
      consecutive: 2,
    });
  });

  it("paces the server's own reads at six a minute by default", async () => {
    const h = harness();
    const ids = Array.from({ length: 12 }, (_, i) => `w${String(i).padStart(10, "0")}`);
    await store().enqueueWanted(ids, "feed", 0, NOW);
    for (let i = 0; i < 6; i++) await runTick(env, h.deps, NOW);
    // Two a tick, three ticks fill the minute; the rest wait for the next one.
    expect(h.llm.requests).toHaveLength(6);
    await runTick(env, h.deps, NOW + 60);
    expect(h.llm.requests).toHaveLength(8);
  });

  it("respects the budgets", async () => {
    const h = harness();
    await store().enqueueWanted([W1], "feed", 0, NOW);
    await runTick({ ...env, DAILY_GEN_BUDGET: "0" }, h.deps, NOW);
    await runTick({ ...env, YT_FETCH_PER_MIN: "0" }, h.deps, NOW);
    expect(h.youtube.calls).toEqual([]);
  });

  it("finishes the row when the pipeline throws", async () => {
    const youtube = fakeYouTube();
    youtube.fetchPlayer = () => Promise.reject(new Error("exploded"));
    const h = harness({ youtube });
    await store().enqueueWanted([W1], "feed", 0, NOW);
    await runTick(env, h.deps, NOW);
    expect(await store().peek(W1, NOW)).toMatchObject({ status: "none", reason: "failed" });
  });
});

describe("scheduled handler", () => {
  const controller = { scheduledTime: NOW * 1000, cron: "* * * * *", noRetry() {} };

  it("runs a tick with the injected clock", async () => {
    const h = harness();
    await store().enqueueWanted([W1], "feed", 0, NOW);
    const ctx = createExecutionContext();
    await createHandler(h.deps).scheduled!(controller as never, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await store().peek(W1, NOW)).toEqual({ status: "ok", title: "A Fine Title" });
  });

  it("logs a failed tick without throwing or naming a video", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => {
      logged.push(line);
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const llm = fakeLlm();
    Object.defineProperty(llm, "PROMPT_VERSION", {
      get() {
        throw new Error("cannot version");
      },
    });
    const h = harness({ llm });
    await store().enqueueWanted([W1], "feed", 0, NOW);
    const ctx = createExecutionContext();
    await createHandler(h.deps).scheduled!(controller as never, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(logged.some((l) => l.includes("tick_failed") && l.includes("cannot version"))).toBe(
      true,
    );
    expect(logged.join("\n")).not.toContain(W1);
  });
});
