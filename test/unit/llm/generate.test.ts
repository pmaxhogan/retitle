import { afterEach, describe, expect, it, vi } from "vitest";

import { generateTitle as generateFromIndex, llm, PROMPT_VERSION } from "../../../src/llm/index.ts";
import { generateTitle, PROVIDER_TIMEOUT_MS } from "../../../src/llm/generate.ts";
import { buildMessages } from "../../../src/llm/prompt.ts";
import type { Completion, Provider, TitleRequest } from "../../../src/types.ts";

const REQ: TitleRequest = {
  transcript: "today we build a small steam engine from scrap metal in the garage",
  sampled: false,
  language: "en",
  lengthSeconds: 600,
  originalTitle: "I BUILT AN ENGINE",
  channel: "Garage Works",
  keywords: [],
  description: "",
};

const GOOD = '{"title": "Building a small steam engine from scrap metal"}';
const TITLE_CASE = '{"title": "Building A Small Steam Engine From Scrap Metal"}';

type Step = string | Completion | Error;

function fake(name: string, steps: Step[]) {
  const complete = vi.fn(async (_system: string, _user: string, _signal?: AbortSignal) => {
    const step = steps.shift() ?? new Error("script exhausted");
    if (step instanceof Error) throw step;
    return typeof step === "string" ? { text: step } : step;
  });
  const provider: Provider = { name, model: `${name}-model`, complete };
  return { provider, complete };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("generateTitle", () => {
  it("returns the title on the first try", async () => {
    const a = fake("a", [{ text: GOOD, inputTokens: 700, outputTokens: 14 }]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out).toEqual({
      kind: "ok",
      title: "Building a small steam engine from scrap metal",
      provider: "a",
      model: "a-model",
      attempts: 1,
      inputTokens: 700,
      outputTokens: 14,
      steps: [
        {
          provider: "a",
          model: "a-model",
          round: 1,
          ms: expect.any(Number),
          inputTokens: 700,
          outputTokens: 14,
          result: "ok",
          answer: GOOD,
        },
      ],
    });
    const { system, user } = buildMessages(REQ);
    expect(a.complete).toHaveBeenCalledWith(system, user, expect.any(AbortSignal));
  });

  it("makes one corrective retry on the same provider with the same system prompt", async () => {
    const a = fake("a", [
      { text: TITLE_CASE, inputTokens: 700, outputTokens: 14 },
      { text: GOOD, inputTokens: 800, outputTokens: 12 },
    ]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out).toMatchObject({ kind: "ok", attempts: 2, inputTokens: 1500, outputTokens: 26 });

    const [first, second] = a.complete.mock.calls;
    expect(second?.[0]).toBe(first?.[0]);
    const base = first?.[1] ?? "";
    expect(second?.[1].startsWith(`${base}\n`)).toBe(true);
    const tail = (second?.[1] ?? "").slice(base.length + 1);
    expect(tail).toMatch(/^Your previous answer was rejected: .*Title Case.*\. Previous answer: /);
    expect(tail).toContain(TITLE_CASE);
    expect(tail.endsWith("Answer again with one JSON object.")).toBe(true);
    expect(tail).not.toContain("\n");
  });

  it("caps the echoed previous answer at 200 characters", async () => {
    const long = `{"title": "${"Word ".repeat(80)}"}`;
    const a = fake("a", [long, GOOD]);
    await generateTitle(REQ, [a.provider]);
    const retry = a.complete.mock.calls[1]?.[1] ?? "";
    const echoed = retry.split("Previous answer: ")[1]?.split(". Answer again")[0] ?? "";
    expect(echoed.length).toBeLessThanOrEqual(200);
  });

  it("falls through to the next provider when the retry also fails", async () => {
    const a = fake("a", [TITLE_CASE, TITLE_CASE]);
    const b = fake("b", [GOOD]);
    const out = await generateTitle(REQ, [a.provider, b.provider]);
    expect(out).toMatchObject({ kind: "ok", provider: "b", model: "b-model", attempts: 3 });
    expect(a.complete).toHaveBeenCalledTimes(2);
    expect(b.complete).toHaveBeenCalledTimes(1);
    // The second provider starts from the plain user message, not the corrective one.
    expect(b.complete.mock.calls[0]?.[1]).toBe(buildMessages(REQ).user);
  });

  it("goes to the next provider when one throws, without retrying it", async () => {
    const a = fake("a", [new Error("503 upstream")]);
    const b = fake("b", [GOOD]);
    const out = await generateTitle(REQ, [a.provider, b.provider]);
    expect(out).toMatchObject({ kind: "ok", provider: "b", attempts: 2 });
    expect(a.complete).toHaveBeenCalledTimes(1);
  });

  it("stops at the first decline", async () => {
    const a = fake("a", ['{"title": null, "reason": "only song lyrics"}']);
    const b = fake("b", [GOOD]);
    const out = await generateTitle(REQ, [a.provider, b.provider]);
    expect(out).toEqual({
      kind: "declined",
      reason: "only song lyrics",
      provider: "a",
      model: "a-model",
      attempts: 1,
      steps: [
        {
          provider: "a",
          model: "a-model",
          round: 1,
          ms: expect.any(Number),
          result: "declined",
          note: "only song lyrics",
          answer: '{"title": null, "reason": "only song lyrics"}',
        },
      ],
    });
    expect(b.complete).not.toHaveBeenCalled();
  });

  it("accepts a decline on the corrective retry", async () => {
    const a = fake("a", [TITLE_CASE, '{"title": null, "reason": "too thin"}']);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out).toMatchObject({ kind: "declined", reason: "too thin" });
  });

  it("reports the last problem when every provider fails", async () => {
    const a = fake("a", [TITLE_CASE, TITLE_CASE]);
    const b = fake("b", ['{"title": "Building a steam engine!"}', '{"title": "Engines"}']);
    const out = await generateTitle(REQ, [a.provider, b.provider]);
    expect(out.kind).toBe("error");
    if (out.kind === "error") {
      expect(out.message).toContain("b gave an invalid title");
      expect(out.message).toContain("single word");
    }
  });

  it("reports a provider error when the last thing that happened was a throw", async () => {
    const a = fake("a", [new Error("boom")]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out).toEqual({
      kind: "error",
      message: "a failed: boom",
      attempts: 1,
      steps: [
        {
          provider: "a",
          model: "a-model",
          round: 1,
          ms: expect.any(Number),
          result: "error",
          note: "boom",
        },
      ],
    });
  });

  it("stringifies non-Error throws", async () => {
    const complete = vi.fn(async () => {
      throw "plain string";
    });
    const out = await generateTitle(REQ, [{ name: "a", model: "m", complete }]);
    expect(out).toEqual({
      kind: "error",
      message: "a failed: plain string",
      attempts: 1,
      steps: [
        {
          provider: "a",
          model: "m",
          round: 1,
          ms: expect.any(Number),
          result: "error",
          note: "plain string",
        },
      ],
    });
  });

  it("errors cleanly with no providers", async () => {
    const out = await generateTitle(REQ, []);
    expect(out.kind).toBe("error");
  });

  it("omits token counts when providers report none", async () => {
    const a = fake("a", [GOOD]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out).toMatchObject({ kind: "ok", inputTokens: undefined, outputTokens: undefined });
  });

  it("times out a provider that never answers, aborts it and moves on", async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const hang: Provider = {
      name: "slow",
      model: "slow-model",
      complete: (_s, _u, signal) => {
        seen = signal;
        return new Promise<Completion>(() => {});
      },
    };
    const b = fake("b", [GOOD]);
    const pending = generateTitle(REQ, [hang, b.provider]);
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS + 1);
    const out = await pending;
    expect(PROVIDER_TIMEOUT_MS).toBe(12_000);
    expect(seen?.aborted).toBe(true);
    expect(out).toMatchObject({ kind: "ok", provider: "b", attempts: 2 });
  });

  it("names the timeout when it is the last failure", async () => {
    vi.useFakeTimers();
    const hang: Provider = {
      name: "slow",
      model: "m",
      complete: () => new Promise<Completion>(() => {}),
    };
    const pending = generateTitle(REQ, [hang]);
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS + 1);
    expect(await pending).toEqual({
      kind: "error",
      message: "slow failed: timed out after 12s",
      attempts: 1,
      steps: [
        {
          provider: "slow",
          model: "m",
          round: 1,
          ms: expect.any(Number),
          result: "error",
          note: "timed out after 12s",
        },
      ],
    });
  });
});

describe("generateTitle steps and usage", () => {
  it("records one ok step for a first-try answer, with the trimmed answer and its tokens", async () => {
    const a = fake("a", [{ text: `  \n${GOOD}\n `, inputTokens: 10, outputTokens: 3 }]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out.kind).toBe("ok");
    expect(out.attempts).toBe(1);
    expect(out.inputTokens).toBe(10);
    expect(out.outputTokens).toBe(3);
    expect(out.steps).toHaveLength(1);
    expect(out.steps?.[0]).toMatchObject({ round: 1, result: "ok", answer: GOOD });
    expect(out.steps?.[0]?.note).toBeUndefined();
  });

  it("records an invalid first round and an ok second round, and sums the tokens", async () => {
    const a = fake("a", [
      { text: TITLE_CASE, inputTokens: 700, outputTokens: 14 },
      { text: GOOD, inputTokens: 800, outputTokens: 12 },
    ]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out).toMatchObject({ kind: "ok", attempts: 2, inputTokens: 1500, outputTokens: 26 });
    expect(out.steps).toHaveLength(2);
    expect(out.steps?.[0]).toMatchObject({
      provider: "a",
      model: "a-model",
      round: 1,
      result: "invalid",
      inputTokens: 700,
      outputTokens: 14,
      answer: TITLE_CASE,
    });
    expect(out.steps?.[0]?.note).toMatch(/Title Case/);
    expect(out.steps?.[1]).toMatchObject({
      provider: "a",
      round: 2,
      result: "ok",
      inputTokens: 800,
      outputTokens: 12,
      answer: GOOD,
    });
    for (const step of out.steps ?? []) expect(step.ms).toBeGreaterThanOrEqual(0);
  });

  it("falls through to the second provider after two bad rounds and lists all three calls", async () => {
    const a = fake("a", [TITLE_CASE, TITLE_CASE]);
    const b = fake("b", [GOOD]);
    const out = await generateTitle(REQ, [a.provider, b.provider]);
    expect(out).toMatchObject({ kind: "ok", provider: "b", attempts: 3 });
    expect(out.steps?.map((s) => [s.provider, s.round, s.result])).toEqual([
      ["a", 1, "invalid"],
      ["a", 2, "invalid"],
      ["b", 1, "ok"],
    ]);
  });

  it("goes to the next provider after a throw and keeps the throw as an error step", async () => {
    const a = fake("a", [new Error("503 upstream")]);
    const b = fake("b", [GOOD]);
    const out = await generateTitle(REQ, [a.provider, b.provider]);
    expect(out.steps?.map((s) => [s.provider, s.round, s.result])).toEqual([
      ["a", 1, "error"],
      ["b", 1, "ok"],
    ]);
    expect(out.steps?.[0]?.note).toBe("503 upstream");
    expect(out.steps?.[0]?.answer).toBeUndefined();
    expect(out.steps?.[0]?.inputTokens).toBeUndefined();
  });

  it("carries steps and tokens on a decline, including one after an invalid round", async () => {
    const a = fake("a", [
      { text: TITLE_CASE, inputTokens: 5, outputTokens: 1 },
      { text: '{"title": null, "reason": "too thin"}', inputTokens: 6, outputTokens: 2 },
    ]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out).toMatchObject({
      kind: "declined",
      reason: "too thin",
      attempts: 2,
      inputTokens: 11,
      outputTokens: 3,
    });
    expect(out.steps?.map((s) => s.result)).toEqual(["invalid", "declined"]);
    expect(out.steps?.[1]?.note).toBe("too thin");
  });

  it("carries steps, attempts and tokens on an error after every provider failed", async () => {
    const a = fake("a", [
      { text: TITLE_CASE, inputTokens: 1, outputTokens: 1 },
      { text: TITLE_CASE, inputTokens: 1, outputTokens: 1 },
    ]);
    const b = fake("b", [
      { text: '{"title": "Engines"}', inputTokens: 2, outputTokens: 1 },
      new Error("boom"),
    ]);
    const out = await generateTitle(REQ, [a.provider, b.provider]);
    expect(out.kind).toBe("error");
    expect(out.attempts).toBe(4);
    expect(out.inputTokens).toBe(4);
    expect(out.outputTokens).toBe(3);
    expect(out.steps?.map((s) => [s.provider, s.round, s.result])).toEqual([
      ["a", 1, "invalid"],
      ["a", 2, "invalid"],
      ["b", 1, "invalid"],
      ["b", 2, "error"],
    ]);
  });

  it("has no steps and no attempts when there is no provider", async () => {
    const out = await generateTitle(REQ, []);
    expect(out.kind).toBe("error");
    expect(out.attempts).toBe(0);
    expect(out.steps).toEqual([]);
    expect(out.inputTokens).toBeUndefined();
  });

  it("records a timeout as an error step, with the time it took", async () => {
    vi.useFakeTimers();
    const hang: Provider = {
      name: "slow",
      model: "slow-model",
      complete: () => new Promise<Completion>(() => {}),
    };
    const b = fake("b", [GOOD]);
    const pending = generateTitle(REQ, [hang, b.provider]);
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS + 1);
    const out = await pending;
    expect(out.steps?.[0]).toMatchObject({
      provider: "slow",
      model: "slow-model",
      round: 1,
      result: "error",
      note: "timed out after 12s",
    });
    expect(out.steps?.[0]?.ms).toBeGreaterThanOrEqual(PROVIDER_TIMEOUT_MS);
    expect(out.steps?.[1]).toMatchObject({ provider: "b", result: "ok" });
  });

  it("cuts a long answer to 300 characters and a long note to 200", async () => {
    const long = "x".repeat(900);
    const a = fake("a", [long, long]);
    const out = await generateTitle(REQ, [a.provider]);
    expect(out.kind).toBe("error");
    for (const step of out.steps ?? []) {
      expect(step.answer).toBe(long.slice(0, 300));
      expect((step.note ?? "").length).toBeLessThanOrEqual(200);
    }

    const reason = "r".repeat(500);
    const b = fake("b", [`{"title": null, "reason": "${reason}"}`]);
    const declined = await generateTitle(REQ, [b.provider]);
    expect(declined.kind).toBe("declined");
    expect(declined.steps?.[0]?.note).toBe(reason.slice(0, 200));

    const c = fake("c", [new Error("e".repeat(500))]);
    const failed = await generateTitle(REQ, [c.provider]);
    expect(failed.steps?.[0]?.note).toBe("e".repeat(200));
  });
});

describe("index", () => {
  it("exposes the LlmApi", () => {
    expect(PROMPT_VERSION).toBe(1);
    expect(llm.PROMPT_VERSION).toBe(PROMPT_VERSION);
    expect(llm.generateTitle).toBe(generateFromIndex);
  });
});
