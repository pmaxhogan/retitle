import type { Completion, FetchFn, Provider } from "../types.ts";

/** The slice of the Workers AI binding used here. */
export interface AiRunner {
  run(model: string, input: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
}

export interface ProviderConfig {
  LLM_PROVIDERS: string;
  WORKERS_AI_MODEL: string;
  ANTHROPIC_MODEL: string;
  ANTHROPIC_API_KEY?: string;
  AI: AiRunner;
}

const MAX_OUTPUT_TOKENS = 200;
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function workersAiProvider(ai: AiRunner, model: string): Provider {
  return {
    name: "workers-ai",
    model,
    async complete(system, user, signal): Promise<Completion> {
      const input = {
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_tokens: MAX_OUTPUT_TOKENS,
        temperature: 0.2,
        // Models that think first can spend the whole budget on reasoning and return nothing.
        chat_template_kwargs: { enable_thinking: false },
      };
      const out = await ai.run(model, input, signal ? { signal } : undefined);
      if (!isObject(out)) throw new Error("workers-ai: unexpected response shape");

      let text: unknown = out.response;
      if (typeof text !== "string") {
        const choices = out.choices;
        const first = Array.isArray(choices) ? (choices[0] as unknown) : undefined;
        const message = isObject(first) ? first.message : undefined;
        text = isObject(message) ? message.content : undefined;
      }
      if (typeof text !== "string" || text.trim() === "") {
        throw new Error("workers-ai: empty response (no content returned)");
      }

      const usage = isObject(out.usage) ? out.usage : {};
      return {
        text,
        inputTokens: num(usage.prompt_tokens),
        outputTokens: num(usage.completion_tokens),
      };
    },
  };
}

export function anthropicProvider(apiKey: string, model: string, fetchFn: FetchFn): Provider {
  return {
    name: "anthropic",
    model,
    async complete(system, user, signal): Promise<Completion> {
      // No temperature, top_p, top_k or assistant prefill: the target models reject them.
      const body = {
        model,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
        thinking: { type: "disabled" },
      };
      const res = await fetchFn(ANTHROPIC_URL, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`anthropic: HTTP ${res.status} ${detail}`.trimEnd());
      }

      const data: unknown = await res.json();
      const blocks =
        isObject(data) && Array.isArray(data.content) ? (data.content as unknown[]) : [];
      const block = blocks.find((b) => isObject(b) && b.type === "text");
      const text = isObject(block) ? block.text : undefined;
      if (typeof text !== "string" || text.trim() === "") {
        throw new Error("anthropic: empty response (no text block)");
      }

      const usage = isObject(data) && isObject(data.usage) ? data.usage : {};
      const input = [
        usage.input_tokens,
        usage.cache_read_input_tokens,
        usage.cache_creation_input_tokens,
      ];
      const known = input.map(num).filter((n): n is number => n !== undefined);
      return {
        text,
        inputTokens: known.length > 0 ? known.reduce((a, b) => a + b, 0) : undefined,
        outputTokens: num(usage.output_tokens),
      };
    },
  };
}

/** Providers in the priority order named by LLM_PROVIDERS; never an empty list. */
export function makeProviders(cfg: ProviderConfig, fetchFn: FetchFn): Provider[] {
  const names = cfg.LLM_PROVIDERS.split(",")
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n !== "");
  const out: Provider[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    if (name === "workers-ai") {
      out.push(workersAiProvider(cfg.AI, cfg.WORKERS_AI_MODEL));
    } else if (name === "anthropic" && cfg.ANTHROPIC_API_KEY) {
      out.push(anthropicProvider(cfg.ANTHROPIC_API_KEY, cfg.ANTHROPIC_MODEL, fetchFn));
    } else {
      continue;
    }
    seen.add(name);
  }
  if (out.length === 0) out.push(workersAiProvider(cfg.AI, cfg.WORKERS_AI_MODEL));
  return out;
}
