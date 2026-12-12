import type { LlmApi } from "../types.ts";
import { generateTitle } from "./generate.ts";

/** Bump when the prompt or the validation rules change in a way that should regenerate titles. */
export const PROMPT_VERSION = 5;

export { generateTitle } from "./generate.ts";
export { buildMessages, SYSTEM_PROMPT } from "./prompt.ts";
export { anthropicProvider, makeProviders, workersAiProvider } from "./providers.ts";
export type { AiRunner, ProviderConfig } from "./providers.ts";
export { validateTitle } from "./validate.ts";

export const llm: LlmApi = { PROMPT_VERSION, generateTitle };
