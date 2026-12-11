import type { Completion, LlmOutcome, Provider, TitleRequest } from "../types.ts";
import { buildMessages } from "./prompt.ts";
import { validateTitle } from "./validate.ts";

export const PROVIDER_TIMEOUT_MS = 12_000;

/** Aborts the provider call and also stops waiting, for providers that ignore the signal. */
async function callWithTimeout(
  provider: Provider,
  system: string,
  user: string,
): Promise<Completion> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${PROVIDER_TIMEOUT_MS / 1000}s`));
    }, PROVIDER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([provider.complete(system, user, controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function addTokens(total: number | undefined, more: number | undefined): number | undefined {
  return more === undefined ? total : (total ?? 0) + more;
}

export async function generateTitle(req: TitleRequest, providers: Provider[]): Promise<LlmOutcome> {
  const { system, user } = buildMessages(req);
  let attempts = 0;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let lastProblem = "no provider is configured";

  for (const provider of providers) {
    let prompt = user;
    for (let round = 0; round < 2; round++) {
      attempts++;
      let completion: Completion;
      try {
        completion = await callWithTimeout(provider, system, prompt);
      } catch (err) {
        lastProblem = `${provider.name} failed: ${messageOf(err)}`;
        break;
      }
      inputTokens = addTokens(inputTokens, completion.inputTokens);
      outputTokens = addTokens(outputTokens, completion.outputTokens);

      const verdict = validateTitle(completion.text, { originalTitle: req.originalTitle });
      if (verdict.ok) {
        return {
          kind: "ok",
          title: verdict.title,
          provider: provider.name,
          model: provider.model,
          attempts,
          inputTokens,
          outputTokens,
        };
      }
      if (verdict.declined) {
        return {
          kind: "declined",
          reason: verdict.reason,
          provider: provider.name,
          model: provider.model,
        };
      }

      lastProblem = `${provider.name} gave an invalid title: ${verdict.problem}`;
      const previous = completion.text.trim().slice(0, 200);
      prompt =
        `${user}\n` +
        `Your previous answer was rejected: ${verdict.problem.replace(/[.\s]+$/, "")}. ` +
        `Previous answer: ${previous}. Answer again with one JSON object.`;
    }
  }

  return { kind: "error", message: lastProblem };
}
