import type { LlmStep } from "../types.ts";

/**
 * List prices in US dollars per million tokens, read from each provider's price page on
 * PRICES_AS_OF. They are only for the estimate on the admin page: a model that is not listed
 * has no estimate, and nothing here is ever billed or enforced.
 *
 * Input is counted at the full rate. Cached input is cheaper, so the real cost of a provider
 * that caches the fixed prompt is a little lower than the estimate. Free allowances are ignored.
 */
export const PRICES_AS_OF = "2026-12-12";

const PER_MILLION: ReadonlyMap<string, { input: number; output: number }> = new Map([
  ["claude-haiku-5-5", { input: 0.1, output: 0.5 }],
  ["@cf/deepseek-ai/deepseek-v4.1-flash-1017", { input: 0.3, output: 1.2 }],
]);

/** Cost of one call or of a model's total. null when the model has no listed price. */
export function estimateCostUsd(
  model: string | null | undefined,
  inputTokens: number | null | undefined,
  outputTokens: number | null | undefined,
): number | null {
  const price = model ? PER_MILLION.get(model) : undefined;
  if (price === undefined) return null;
  if (typeof inputTokens !== "number" && typeof outputTokens !== "number") return null;
  return ((inputTokens ?? 0) * price.input + (outputTokens ?? 0) * price.output) / 1_000_000;
}

/**
 * Cost of a run: the sum over its model calls. A run recorded without steps is priced from
 * its totals and the model that answered. null when any part of it has no listed price.
 */
export function estimateRunCostUsd(run: {
  steps: readonly LlmStep[];
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}): number | null {
  if (run.steps.length === 0) return estimateCostUsd(run.model, run.inputTokens, run.outputTokens);
  let total = 0;
  let counted = false;
  for (const step of run.steps) {
    if (typeof step.inputTokens !== "number" && typeof step.outputTokens !== "number") continue;
    const cost = estimateCostUsd(step.model, step.inputTokens, step.outputTokens);
    if (cost === null) return null;
    total += cost;
    counted = true;
  }
  return counted ? total : null;
}
