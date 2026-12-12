import type { Completion, LlmOutcome, LlmStep, Provider, TitleRequest } from "../types.ts";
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

const NOTE_MAX = 200;
const ANSWER_MAX = 300;

export async function generateTitle(req: TitleRequest, providers: Provider[]): Promise<LlmOutcome> {
  const { system, user } = buildMessages(req);
  let attempts = 0;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let lastProblem = "no provider is configured";
  const steps: LlmStep[] = [];
  const usage = () => ({ attempts, inputTokens, outputTokens, steps });

  for (const provider of providers) {
    let prompt = user;
    for (let round = 0; round < 2; round++) {
      attempts++;
      const step: LlmStep = {
        provider: provider.name,
        model: provider.model,
        round: round + 1,
        ms: 0,
        result: "error",
      };
      steps.push(step);
      const started = Date.now();
      let completion: Completion;
      try {
        completion = await callWithTimeout(provider, system, prompt);
      } catch (err) {
        step.ms = Date.now() - started;
        step.note = messageOf(err).slice(0, NOTE_MAX);
        lastProblem = `${provider.name} failed: ${messageOf(err)}`;
        break;
      }
      step.ms = Date.now() - started;
      step.inputTokens = completion.inputTokens;
      step.outputTokens = completion.outputTokens;
      step.answer = completion.text.trim().slice(0, ANSWER_MAX);
      inputTokens = addTokens(inputTokens, completion.inputTokens);
      outputTokens = addTokens(outputTokens, completion.outputTokens);

      const verdict = validateTitle(completion.text, { originalTitle: req.originalTitle });
      if (verdict.ok) {
        step.result = "ok";
        return {
          kind: "ok",
          title: verdict.title,
          provider: provider.name,
          model: provider.model,
          ...usage(),
        };
      }
      if (verdict.declined) {
        step.result = "declined";
        step.note = verdict.reason.slice(0, NOTE_MAX);
        return {
          kind: "declined",
          reason: verdict.reason,
          provider: provider.name,
          model: provider.model,
          ...usage(),
        };
      }

      step.result = "invalid";
      step.note = verdict.problem.slice(0, NOTE_MAX);
      lastProblem = `${provider.name} gave an invalid title: ${verdict.problem}`;
      const previous = completion.text.trim().slice(0, 200);
      prompt =
        `${user}\n` +
        `Your previous answer was rejected: ${verdict.problem.replace(/[.\s]+$/, "")}. ` +
        `Previous answer: ${previous}. Answer again with one JSON object.`;
    }
  }

  return { kind: "error", message: lastProblem, ...usage() };
}
