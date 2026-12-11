import { describe, expect, it, vi } from "vitest";

import {
  anthropicProvider,
  makeProviders,
  workersAiProvider,
  type AiRunner,
} from "../../../src/llm/providers.ts";
import type { FetchFn } from "../../../src/types.ts";

function fakeAi(output: unknown) {
  const run = vi.fn(
    async (_model: string, _input: unknown, _options?: { signal?: AbortSignal }) => output,
  );
  return { ai: { run } satisfies AiRunner, run };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("workersAiProvider", () => {
  it("sends the measured request shape", async () => {
    const { ai, run } = fakeAi({ response: '{"title":"A b"}' });
    const p = workersAiProvider(ai, "@cf/test/model");
    expect(p.name).toBe("workers-ai");
    expect(p.model).toBe("@cf/test/model");
    await p.complete("SYS", "USR");
    expect(run).toHaveBeenCalledTimes(1);
    const [model, input, options] = run.mock.calls[0] ?? [];
    expect(model).toBe("@cf/test/model");
    expect(input).toEqual({
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "USR" },
      ],
      max_tokens: 200,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(options).toBeUndefined();
  });

  it("passes the abort signal through", async () => {
    const { ai, run } = fakeAi({ response: "x y" });
    const ctl = new AbortController();
    await workersAiProvider(ai, "m").complete("s", "u", ctl.signal);
    expect(run.mock.calls[0]?.[2]).toEqual({ signal: ctl.signal });
  });

  it("parses the response shape with usage", async () => {
    const { ai } = fakeAi({
      response: "hello there",
      usage: { prompt_tokens: 700, completion_tokens: 15 },
    });
    expect(await workersAiProvider(ai, "m").complete("s", "u")).toEqual({
      text: "hello there",
      inputTokens: 700,
      outputTokens: 15,
    });
  });

  it("parses the OpenAI style shape", async () => {
    const { ai } = fakeAi({
      choices: [{ message: { content: "from choices" } }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    });
    expect(await workersAiProvider(ai, "m").complete("s", "u")).toEqual({
      text: "from choices",
      inputTokens: 5,
      outputTokens: 2,
    });
  });

  it("leaves token counts undefined when usage is missing", async () => {
    const { ai } = fakeAi({ response: "a b" });
    const c = await workersAiProvider(ai, "m").complete("s", "u");
    expect(c.inputTokens).toBeUndefined();
    expect(c.outputTokens).toBeUndefined();
  });

  it.each([
    ["empty string", { response: "" }],
    ["whitespace", { response: "  \n" }],
    [
      "null content with reasoning",
      { choices: [{ message: { content: null, reasoning_content: "hmm" } }] },
    ],
    ["no choices", { choices: [] }],
    ["unknown shape", { output: [] }],
    ["not an object", "oops"],
    ["null", null],
  ])("throws on %s", async (_name, output) => {
    const { ai } = fakeAi(output);
    await expect(workersAiProvider(ai, "m").complete("s", "u")).rejects.toThrow(/workers-ai/);
  });
});

describe("anthropicProvider", () => {
  const okBody = {
    content: [
      { type: "thinking", thinking: "..." },
      { type: "text", text: '{"title": "A b"}' },
    ],
    usage: {
      input_tokens: 100,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 5,
      output_tokens: 12,
    },
  };

  it("sends the documented request and none of the forbidden parameters", async () => {
    const fetchFn = vi.fn<FetchFn>(async () => jsonResponse(okBody));
    const p = anthropicProvider("sk-secret", "claude-haiku-5-5", fetchFn);
    expect(p.name).toBe("anthropic");
    expect(p.model).toBe("claude-haiku-5-5");
    const ctl = new AbortController();
    await p.complete("SYS", "USR", ctl.signal);

    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(ctl.signal);
    expect(init?.headers).toEqual({
      "x-api-key": "sk-secret",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      model: "claude-haiku-5-5",
      max_tokens: 200,
      system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "USR" }],
      thinking: { type: "disabled" },
    });
    for (const key of ["temperature", "top_p", "top_k"]) expect(body).not.toHaveProperty(key);
    // No assistant turn, so no prefill.
    expect((body.messages as Array<{ role: string }>).map((m) => m.role)).toEqual(["user"]);
  });

  it("returns the first text block and sums input token counts", async () => {
    const fetchFn = vi.fn<FetchFn>(async () => jsonResponse(okBody));
    const c = await anthropicProvider("k", "m", fetchFn).complete("s", "u");
    expect(c).toEqual({ text: '{"title": "A b"}', inputTokens: 905, outputTokens: 12 });
  });

  it("leaves token counts undefined when usage is missing", async () => {
    const fetchFn = vi.fn<FetchFn>(async () =>
      jsonResponse({ content: [{ type: "text", text: "a b" }] }),
    );
    const c = await anthropicProvider("k", "m", fetchFn).complete("s", "u");
    expect(c.inputTokens).toBeUndefined();
    expect(c.outputTokens).toBeUndefined();
  });

  it("throws with the status and a capped body, never the key", async () => {
    const long = "e".repeat(500);
    const fetchFn = vi.fn<FetchFn>(async () => new Response(long, { status: 400 }));
    let err: Error = new Error("not thrown");
    try {
      await anthropicProvider("sk-secret", "m", fetchFn).complete("s", "u");
    } catch (e) {
      err = e as Error;
    }
    expect(err.message).not.toBe("not thrown");
    expect(err.message).toContain("400");
    expect(err.message.length).toBeLessThan(260);
    expect(err.message).not.toContain("sk-secret");
  });

  it("copes with an unreadable error body", async () => {
    const res = new Response("x", { status: 503 });
    vi.spyOn(res, "text").mockRejectedValue(new Error("boom"));
    const fetchFn = vi.fn<FetchFn>(async () => res);
    await expect(anthropicProvider("k", "m", fetchFn).complete("s", "u")).rejects.toThrow(
      /HTTP 503$/,
    );
  });

  it.each([
    ["no content", {}],
    ["only a thinking block", { content: [{ type: "thinking", thinking: "x" }] }],
    ["empty text", { content: [{ type: "text", text: " " }] }],
    ["not an object", "str"],
  ])("throws on %s", async (_name, body) => {
    const fetchFn = vi.fn<FetchFn>(async () => jsonResponse(body));
    await expect(anthropicProvider("k", "m", fetchFn).complete("s", "u")).rejects.toThrow(
      /anthropic: empty response/,
    );
  });

  it("propagates a network failure", async () => {
    const fetchFn = vi.fn<FetchFn>(async () => {
      throw new Error("network down");
    });
    await expect(anthropicProvider("k", "m", fetchFn).complete("s", "u")).rejects.toThrow(
      "network down",
    );
  });
});

describe("makeProviders", () => {
  const { ai } = fakeAi({ response: "a b" });
  const fetchFn = vi.fn<FetchFn>();
  const base = {
    WORKERS_AI_MODEL: "@cf/w",
    ANTHROPIC_MODEL: "claude-haiku-5-5",
    ANTHROPIC_API_KEY: "key",
    AI: ai,
  };
  const names = (list: string) =>
    makeProviders({ ...base, LLM_PROVIDERS: list }, fetchFn).map((p) => `${p.name}:${p.model}`);

  it("keeps the configured priority order", () => {
    expect(names("workers-ai,anthropic")).toEqual([
      "workers-ai:@cf/w",
      "anthropic:claude-haiku-5-5",
    ]);
    expect(names("anthropic, workers-ai")).toEqual([
      "anthropic:claude-haiku-5-5",
      "workers-ai:@cf/w",
    ]);
  });

  it("ignores unknown names, blanks, case and duplicates", () => {
    expect(names(" Workers-AI ,,openai,workers-ai")).toEqual(["workers-ai:@cf/w"]);
  });

  it("skips anthropic without a key", () => {
    const list = makeProviders(
      { ...base, ANTHROPIC_API_KEY: undefined, LLM_PROVIDERS: "anthropic,workers-ai" },
      fetchFn,
    );
    expect(list.map((p) => p.name)).toEqual(["workers-ai"]);
    const empty = makeProviders(
      { ...base, ANTHROPIC_API_KEY: "", LLM_PROVIDERS: "anthropic" },
      fetchFn,
    );
    expect(empty.map((p) => p.name)).toEqual(["workers-ai"]);
  });

  it("falls back to workers-ai when nothing usable is configured", () => {
    expect(names("")).toEqual(["workers-ai:@cf/w"]);
    expect(names("nonsense")).toEqual(["workers-ai:@cf/w"]);
  });

  it("wires the injected fetch into the anthropic provider", async () => {
    const f = vi.fn<FetchFn>(async () =>
      jsonResponse({ content: [{ type: "text", text: "a b" }] }),
    );
    const [p] = makeProviders({ ...base, LLM_PROVIDERS: "anthropic" }, f);
    await p?.complete("s", "u");
    expect(f).toHaveBeenCalledTimes(1);
  });
});
