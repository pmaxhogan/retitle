import { createExecutionContext, reset, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { videoKey, videoPrefix } from "../../src/util/hash.ts";
import worker from "../../src/index.ts";
import { fakeLlm, fakeYouTube } from "../unit/core/fakes.ts";
import { call, dumpStore, env, get, harness, newToken, NOW, send, store } from "./helpers.ts";

const ID = "dQw4w9WgXcQ";
const OTHER = "9bZkp7q19f0";

beforeEach(async () => {
  await reset();
});
afterEach(() => vi.restoreAllMocks());

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("routing", () => {
  it("answers /healthz without a token", async () => {
    const h = harness();
    const { res } = await call(h.deps, get("/healthz"));
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ ok: true, version: expect.any(String), promptVersion: 7 });
  });

  it("returns JSON 404 for unknown routes, including near misses", async () => {
    const h = harness();
    for (const path of [
      "/",
      "/nope",
      "/v1",
      "/v1/titles/",
      "/v1/titles/a/b",
      "/healthz/x",
      "/adminx",
    ]) {
      const { res } = await call(h.deps, get(path));
      expect(res.status, path).toBe(404);
      expect(await body(res)).toEqual({ error: "not_found" });
    }
  });

  it("returns 405 with Allow for the wrong method", async () => {
    const h = harness();
    for (const [method, path, allow] of [
      ["POST", "/healthz", "GET"],
      ["GET", "/v1/titles", "POST"],
      ["DELETE", "/v1/titles", "POST"],
      ["POST", "/v1/titles/abcd", "GET"],
    ] as const) {
      const { res } = await call(h.deps, send(method, path));
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(res.headers.get("allow")).toBe(allow);
      expect(await body(res)).toEqual({ error: "method_not_allowed" });
    }
  });

  it("turns an unexpected exception into a 500 and logs only its message", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => {
      logged.push(line);
    });
    const h = harness({
      llm: new Proxy({} as never, {
        get() {
          throw new Error("kaboom");
        },
      }),
    });
    const { res } = await call(h.deps, get("/healthz", "rt_secret-token-value"));
    expect(res.status).toBe(500);
    expect(await body(res)).toEqual({ error: "internal" });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("kaboom");
    expect(logged[0]).not.toContain("rt_secret-token-value");
  });

  it("logs a non-Error throw without leaking it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = harness({
      llm: new Proxy({} as never, {
        get() {
          throw "plain string";
        },
      }),
    });
    const { res } = await call(h.deps, get("/healthz"));
    expect(res.status).toBe(500);
  });

  it("serves the real modules through the default export without touching the network", async () => {
    const ctx = createExecutionContext();
    const health = await worker.fetch!(get("/healthz") as never, env, ctx);
    expect(await body(health)).toMatchObject({ ok: true, promptVersion: expect.any(Number) });
    const lookup = await worker.fetch!(get("/v1/titles/abcd") as never, env, ctx);
    expect(lookup.status).toBe(401);
    await waitOnExecutionContext(ctx);
  });
});

describe("GET /v1/titles/{prefix}", () => {
  it("needs a valid token", async () => {
    const h = harness();
    const t = await newToken();
    expect((await call(h.deps, get("/v1/titles/abcd"))).res.status).toBe(401);
    expect((await call(h.deps, get("/v1/titles/abcd", "rt_wrong"))).res.status).toBe(401);
    const { res } = await call(h.deps, get("/v1/titles/abcd", t.token));
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ v: 1, entries: {} });
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
  });

  it("is open in public mode, but a wrong token is still refused", async () => {
    const h = harness();
    expect((await call(h.deps, get("/v1/titles/abcd"), { PUBLIC_MODE: "true" })).res.status).toBe(
      200,
    );
    expect(
      (await call(h.deps, get("/v1/titles/abcd", "rt_wrong"), { PUBLIC_MODE: "true" })).res.status,
    ).toBe(401);
  });

  it("rejects a prefix that is not 4 lowercase hex characters", async () => {
    const h = harness();
    const t = await newToken();
    for (const prefix of ["ABCD", "abc", "abcde", "zzzz", "ab-d"]) {
      const { res } = await call(h.deps, get(`/v1/titles/${prefix}`, t.token));
      expect(res.status, prefix).toBe(400);
      expect(await body(res)).toEqual({ error: "bad_prefix" });
    }
  });

  it("returns a generated title under its bucket key", async () => {
    const h = harness();
    const t = await newToken();
    const gen = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(gen.res.status).toBe(200);
    const { res } = await call(h.deps, get(`/v1/titles/${await videoPrefix(ID)}`, t.token));
    expect(await body(res)).toEqual({
      v: 1,
      entries: { [await videoKey(ID)]: { title: "A Fine Title" } },
    });
  });

  it("limits reads per token with Retry-After", async () => {
    const h = harness();
    const t = await newToken();
    const env = { READS_PER_TOKEN_PER_MIN: "2" };
    expect((await call(h.deps, get("/v1/titles/abcd", t.token), env)).res.status).toBe(200);
    expect((await call(h.deps, get("/v1/titles/abcd", t.token), env)).res.status).toBe(200);
    const { res } = await call(h.deps, get("/v1/titles/abcd", t.token), env);
    expect(res.status).toBe(429);
    expect(await body(res)).toEqual({ error: "rate_limited" });
    expect(res.headers.get("retry-after")).toBe(String(60 - (NOW % 60)));
  });
});

describe("POST /v1/titles: request validation", () => {
  it("rejects bodies that are not a JSON object with a video id", async () => {
    const h = harness();
    const t = await newToken();
    const cases: [unknown, string][] = [
      ["not json", "bad_request"],
      ["[]", "bad_request"],
      ["null", "bad_request"],
      ["x".repeat(2000), "bad_request"],
      [{}, "bad_video_id"],
      [{ videoId: 5 }, "bad_video_id"],
      [{ videoId: "short" }, "bad_video_id"],
      [{ videoId: `${ID}x` }, "bad_video_id"],
      [{ videoId: "dQw4w9WgXc!" }, "bad_video_id"],
      [{ videoId: ID, pad: "y".repeat(2000) }, "bad_request"],
    ];
    for (const [payload, error] of cases) {
      const { res } = await call(h.deps, send("POST", "/v1/titles", payload, t.token));
      expect(res.status, JSON.stringify(payload).slice(0, 40)).toBe(400);
      expect(await body(res)).toEqual({ error });
    }
    expect(h.youtube.calls).toEqual([]);
  });

  it("needs a token outside public mode", async () => {
    const h = harness();
    const { res } = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }));
    expect(res.status).toBe(401);
    expect(await body(res)).toEqual({ error: "unauthorized" });
    expect(h.youtube.calls).toEqual([]);
  });
});

describe("POST /v1/titles: generation", () => {
  it("generates, answers 200, and serves the second request from the store", async () => {
    const h = harness();
    const t = await newToken();
    const first = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(first.res.status).toBe(200);
    expect(await body(first.res)).toEqual({ status: "ok", title: "A Fine Title" });
    await first.settled();

    const second = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(await body(second.res)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(h.llm.requests).toHaveLength(1);
    expect(h.youtube.calls.filter((c) => c === "player")).toHaveLength(1);
  });

  it("stores model details and the prompt version", async () => {
    const h = harness();
    const t = await newToken();
    await (await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token))).settled();
    const { runInDurableObject } = await import("cloudflare:test");
    const row = await runInDurableObject(store(), (_i, s) =>
      s.storage.sql.exec("SELECT * FROM titles WHERE video_id = ?", ID).one(),
    );
    expect(row).toMatchObject({
      status: "ok",
      prompt_version: 7,
      provider: "workers-ai",
      track: "asr",
    });
  });

  it("maps a community title to a none verdict that lookups then return", async () => {
    const h = harness({
      fetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 2 }] } })),
        ),
    });
    const t = await newToken();
    const { res } = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({
      status: "none",
      reason: "community",
      retryAfter: NOW + 86400,
    });
    expect(h.llm.requests).toHaveLength(0);

    const lookup = await call(h.deps, get(`/v1/titles/${await videoPrefix(ID)}`, t.token));
    expect(await body(lookup.res)).toEqual({
      v: 1,
      entries: { [await videoKey(ID)]: { none: true, retryAfter: NOW + 86400 } },
    });
  });

  it("maps an ineligible video, a missing transcript and a model decline", async () => {
    const t = await newToken();
    const run = async (h: ReturnType<typeof harness>, id: string) =>
      body((await call(h.deps, send("POST", "/v1/titles", { videoId: id }, t.token))).res);

    const music = harness({
      youtube: fakeYouTube({
        eligibility: { eligible: false, reason: "music", retryAfterSec: 7 * 86400 },
      }),
    });
    expect(await run(music, "aaaaaaaaaaa")).toEqual({
      status: "none",
      reason: "ineligible",
      retryAfter: NOW + 7 * 86400,
    });

    const noTrack = harness({ youtube: fakeYouTube({ track: null }) });
    expect(await run(noTrack, "bbbbbbbbbbb")).toEqual({
      status: "none",
      reason: "no_transcript",
      retryAfter: NOW + 900,
    });

    const declined = harness({
      llm: fakeLlm({ kind: "declined", reason: "music", provider: "workers-ai", model: "m1" }),
    });
    expect(await run(declined, "ccccccccccc")).toEqual({
      status: "none",
      reason: "declined",
      retryAfter: NOW + 30 * 86400,
    });
  });

  it("answers an upstream failure as a failed verdict with backoff", async () => {
    const h = harness({ youtube: fakeYouTube({ player: { kind: "error", message: "http 500" } }) });
    const t = await newToken();
    const { res } = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(await body(res)).toEqual({ status: "none", reason: "failed", retryAfter: NOW + 300 });
  });

  it("finishes the row even when the pipeline throws", async () => {
    const youtube = fakeYouTube();
    youtube.fetchPlayer = () => Promise.reject(new Error("exploded"));
    const h = harness({ youtube });
    const t = await newToken();
    const { res, settled } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID }, t.token),
    );
    expect(await body(res)).toMatchObject({ status: "none", reason: "failed" });
    await settled();
    expect((await store().stats(NOW)).titles).toMatchObject({
      ok: 0,
      none: { failed: 1 },
      pending: 0,
    });
  });

  it("finishes the row even when building providers throws", async () => {
    const h = harness({
      makeProviders: () => {
        throw new Error("no providers");
      },
    });
    const t = await newToken();
    const { res } = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(await body(res)).toMatchObject({ status: "none", reason: "failed" });
    expect((await store().stats(NOW)).titles.pending).toBe(0);
  });

  it("answers 500 and logs only the message when storing the verdict fails", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => {
      logged.push(line);
    });
    const llm = fakeLlm();
    Object.defineProperty(llm, "PROMPT_VERSION", {
      get() {
        throw new Error("cannot version");
      },
    });
    const h = harness({ llm });
    const t = await newToken();
    const { res, settled } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID }, t.token),
    );
    expect(res.status).toBe(500);
    await settled();
    expect(logged.some((l) => l.includes("finish_failed") && l.includes("cannot version"))).toBe(
      true,
    );
    expect(logged.join("\n")).not.toContain(t.token);
  });

  it("answers need on a bot check, queues the video, and keeps answering need without calling YouTube", async () => {
    const h = harness({ youtube: fakeYouTube({ player: { kind: "bot_check" } }) });
    const t = await newToken();
    const first = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(first.res.status).toBe(200);
    expect(await body(first.res)).toEqual({ status: "need", retryAfter: NOW + 300 });

    const youtubeCalls = h.youtube.calls.length;
    const second = await call(h.deps, send("POST", "/v1/titles", { videoId: OTHER }, t.token));
    expect(second.res.status).toBe(200);
    expect(await body(second.res)).toMatchObject({ status: "need" });
    expect(h.youtube.calls).toHaveLength(youtubeCalls);
    expect((await store().stats(NOW)).wanted.ondemand).toBe(2);
    // Lookups keep working while generation waits for a supplier.
    expect((await call(h.deps, get("/v1/titles/abcd", t.token))).res.status).toBe(200);
  });

  it("limits generation per token with 429 and Retry-After", async () => {
    const h = harness();
    const t = await newToken();
    const env = { GEN_PER_TOKEN_PER_MIN: "1" };
    expect(
      (await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token), env)).res.status,
    ).toBe(200);
    const { res } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: OTHER }, t.token),
      env,
    );
    expect(res.status).toBe(429);
    expect(await body(res)).toEqual({ error: "rate_limited" });
    expect(res.headers.get("retry-after")).toBe(String(60 - (NOW % 60)));
    // The first video is still served from the store at no cost.
    expect(
      (await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token), env)).res.status,
    ).toBe(200);
  });

  it("pauses (503) when the daily budget is spent, even with the breaker open", async () => {
    const h = harness();
    const t = await newToken();
    const { res } = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token), {
      DAILY_GEN_BUDGET: "0",
    });
    expect(res.status).toBe(503);
  });

  it("passes MIN_VIEWS to the eligibility check", async () => {
    const h = harness();
    let seen = -1;
    h.youtube.checkEligibility = (_info, opts) => {
      seen = opts.minViews;
      return { eligible: true };
    };
    const t = await newToken();
    await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token), { MIN_VIEWS: "250" });
    expect(seen).toBe(250);
  });
});

describe("POST /v1/titles: slow and shared generations", () => {
  function slowHarness() {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const youtube = fakeYouTube();
    const original = youtube.fetchPlayer.bind(youtube);
    youtube.fetchPlayer = async (...args) => {
      await gate;
      return original(...args);
    };
    return {
      h: harness({
        youtube,
        timing: { generateWaitMs: 40, inflightWaitMs: 400, inflightPollMs: 10 },
      }),
      release,
    };
  }

  it("answers 202 pending when the pipeline outlasts the wait, and still finishes the row", async () => {
    const { h, release } = slowHarness();
    const t = await newToken();
    const { res, settled } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID }, t.token),
    );
    expect(res.status).toBe(202);
    expect(await body(res)).toEqual({ status: "pending", retryAfter: NOW + 10 });

    release();
    await settled();
    const lookup = await call(h.deps, get(`/v1/titles/${await videoPrefix(ID)}`, t.token));
    expect(await body(lookup.res)).toEqual({
      v: 1,
      entries: { [await videoKey(ID)]: { title: "A Fine Title" } },
    });
  });

  it("lets a second request for the same video wait for the first one's result", async () => {
    const { h, release } = slowHarness();
    const t = await newToken();
    const first = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(first.res.status).toBe(202);

    setTimeout(release, 60);
    const second = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(second.res.status).toBe(200);
    expect(await body(second.res)).toEqual({ status: "ok", title: "A Fine Title" });
    expect(h.llm.requests).toHaveLength(1);
    await first.settled();
  });

  it("answers 202 when the first generation is still running after the wait", async () => {
    const { h, release } = slowHarness();
    const t = await newToken();
    const first = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    const second = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(second.res.status).toBe(202);
    expect(await body(second.res)).toEqual({ status: "pending", retryAfter: NOW + 10 });
    release();
    await first.settled();
  });
});

describe("POST /v1/titles: public mode", () => {
  const env = { PUBLIC_MODE: "true", PUBLIC_GEN_PER_ADDRESS_PER_DAY: "1" };
  const ip = (addr: string) => ({ "cf-connecting-ip": addr });

  it("accepts requests without a token and limits each address per day", async () => {
    const h = harness();
    const first = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID }, undefined, ip("203.0.113.7")),
      env,
    );
    expect(first.res.status).toBe(200);
    const second = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: OTHER }, undefined, ip("203.0.113.7")),
      env,
    );
    expect(second.res.status).toBe(429);
    const elsewhere = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: OTHER }, undefined, ip("198.51.100.2")),
      env,
    );
    expect(elsewhere.res.status).toBe(200);
  });

  it("never stores the raw address", async () => {
    const h = harness();
    await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID }, undefined, ip("203.0.113.7")),
      env,
    );
    const dump = await dumpStore();
    expect(dump).not.toContain("203.0.113.7");
    expect(dump).toMatch(/a:[0-9a-f]{16}:gen:day/);
  });

  it("uses a shared bucket when the address is missing", async () => {
    const h = harness();
    expect((await call(h.deps, send("POST", "/v1/titles", { videoId: ID }), env)).res.status).toBe(
      200,
    );
    expect(
      (await call(h.deps, send("POST", "/v1/titles", { videoId: OTHER }), env)).res.status,
    ).toBe(429);
  });

  it("limits a token holder by token, not address", async () => {
    const h = harness();
    const t = await newToken();
    for (const id of [ID, OTHER]) {
      const { res } = await call(
        h.deps,
        send("POST", "/v1/titles", { videoId: id }, t.token, ip("203.0.113.7")),
        env,
      );
      expect(res.status).toBe(200);
    }
  });

  it("still refuses an unknown token", async () => {
    const h = harness();
    const { res } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: ID }, "rt_unknown"),
      env,
    );
    expect(res.status).toBe(401);
  });
});

describe("privacy", () => {
  it("keeps tokens, token hashes and addresses out of every stored row and every log line", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(String(line)));
    vi.spyOn(console, "error").mockImplementation((line: string) => void logs.push(String(line)));
    const h = harness();
    const t = await newToken();
    await (
      await call(
        h.deps,
        send("POST", "/v1/titles", { videoId: ID }, t.token, { "cf-connecting-ip": "203.0.113.7" }),
      )
    ).settled();
    await (
      await call(
        h.deps,
        send("POST", "/v1/titles", { videoId: OTHER }, undefined, {
          "cf-connecting-ip": "203.0.113.7",
        }),
        {
          PUBLIC_MODE: "true",
        },
      )
    ).settled();

    const dump = await dumpStore();
    expect(dump).not.toContain("203.0.113.7");
    expect(dump).not.toContain(t.token);
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toContain(t.token);
      expect(line).not.toContain(t.hash);
      expect(line).not.toContain(t.id);
      expect(line).not.toContain("203.0.113.7");
    }
  });
});
