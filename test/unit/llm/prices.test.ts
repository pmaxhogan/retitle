import { describe, expect, it } from "vitest";

import {
  estimateCapCostUsd,
  estimateCostUsd,
  estimateRunCostUsd,
  PRICES_AS_OF,
} from "../../../src/llm/prices.ts";
import type { LlmStep } from "../../../src/types.ts";

const HAIKU = "claude-haiku-5-5";
const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

const step = (model: string, inputTokens?: number, outputTokens?: number): LlmStep => ({
  provider: "p",
  model,
  round: 1,
  ms: 100,
  inputTokens,
  outputTokens,
  result: "ok",
});

describe("estimateCostUsd", () => {
  it("prices input and output tokens at the model's list price", () => {
    // 1M in at $0.10 and 1M out at $0.50.
    expect(estimateCostUsd(HAIKU, 1_000_000, 1_000_000)).toBeCloseTo(0.6, 10);
    expect(estimateCostUsd(HAIKU, 4000, 30)).toBeCloseTo(0.000415, 10);
    expect(estimateCostUsd(DEEPSEEK, 4000, 30)).toBeCloseTo(0.001236, 10);
  });

  it("counts a missing side as zero", () => {
    expect(estimateCostUsd(HAIKU, 1000, null)).toBeCloseTo(0.0001, 10);
    expect(estimateCostUsd(HAIKU, undefined, 1000)).toBeCloseTo(0.0005, 10);
  });

  it("has no estimate for an unlisted model, no model or no tokens", () => {
    expect(estimateCostUsd("m1", 1000, 10)).toBeNull();
    expect(estimateCostUsd(null, 1000, 10)).toBeNull();
    expect(estimateCostUsd(undefined, 1000, 10)).toBeNull();
    expect(estimateCostUsd(HAIKU, null, undefined)).toBeNull();
  });

  it("does not read a price off the object's prototype", () => {
    expect(estimateCostUsd("constructor", 1000, 10)).toBeNull();
    expect(estimateCostUsd("toString", 1000, 10)).toBeNull();
  });

  it("names the day the prices were read", () => {
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("estimateRunCostUsd", () => {
  const totals = { model: HAIKU, inputTokens: 9000, outputTokens: 90 };

  it("sums the calls, each at its own model's price", () => {
    const steps = [step(HAIKU, 4000, 30), step(HAIKU, 4100, 30), step(DEEPSEEK, 4000, 30)];
    expect(estimateRunCostUsd({ ...totals, steps })).toBeCloseTo(
      0.000415 + 0.000425 + 0.001236,
      10,
    );
  });

  it("prices a run recorded without calls from its totals and the answering model", () => {
    expect(estimateRunCostUsd({ ...totals, steps: [] })).toBeCloseTo(0.000945, 10);
    expect(estimateRunCostUsd({ ...totals, model: null, steps: [] })).toBeNull();
  });

  it("skips a call that reported no tokens", () => {
    const steps = [step(HAIKU), step(HAIKU, 4000, 30)];
    expect(estimateRunCostUsd({ ...totals, steps })).toBeCloseTo(0.000415, 10);
  });

  it("has no estimate when no call reported tokens or a call's model is unlisted", () => {
    expect(estimateRunCostUsd({ ...totals, steps: [step(HAIKU)] })).toBeNull();
    const mixed = [step(HAIKU, 4000, 30), step("m1", 4000, 30)];
    expect(estimateRunCostUsd({ ...totals, steps: mixed })).toBeNull();
  });
});

describe("estimateCapCostUsd", () => {
  it("prices Anthropic calls at the model's list price", () => {
    expect(estimateCapCostUsd("anthropic", HAIKU, 4000, 30)).toBeCloseTo(0.000415, 10);
    expect(estimateCapCostUsd("anthropic", HAIKU, undefined, 1000)).toBeCloseTo(0.0005, 10);
  });

  it("counts nothing for any other provider", () => {
    expect(estimateCapCostUsd("workers-ai", DEEPSEEK, 4000, 30)).toBe(0);
    expect(estimateCapCostUsd("workers-ai", HAIKU, 4000, 30)).toBe(0);
    expect(estimateCapCostUsd(null, HAIKU, 4000, 30)).toBe(0);
  });

  it("prices an Anthropic model with no listed price like Haiku, so it cannot slip out of the cap", () => {
    expect(estimateCapCostUsd("anthropic", "claude-next", 4000, 30)).toBeCloseTo(0.000415, 10);
    expect(estimateCapCostUsd("anthropic", null, 4000, 30)).toBeCloseTo(0.000415, 10);
  });

  it("counts a call that reported no tokens as nothing", () => {
    expect(estimateCapCostUsd("anthropic", HAIKU, null, undefined)).toBe(0);
  });
});
