import type { Store } from "./store/store.ts";

/** Bindings, vars and secrets. Vars are strings; see wrangler.jsonc for meanings. */
export interface Env {
  STORE: DurableObjectNamespace<Store>;
  AI: Ai;
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };

  PUBLIC_MODE: string;
  LLM_PROVIDERS: string;
  WORKERS_AI_MODEL: string;
  ANTHROPIC_MODEL: string;
  DEARROW_API: string;
  MIN_VIEWS: string;
  GEN_PER_TOKEN_PER_MIN: string;
  GEN_PER_TOKEN_PER_DAY: string;
  READS_PER_TOKEN_PER_MIN: string;
  PUBLIC_GEN_PER_ADDRESS_PER_DAY: string;
  DAILY_GEN_BUDGET: string;
  DAILY_HAIKU_USD_CAP: string;
  YT_FETCH_PER_MIN: string;
  WANTED_MAX: string;
  SUPPLY_PER_TOKEN_PER_MIN: string;
  SUPPLY_PER_TOKEN_PER_DAY: string;
  PRECOMPUTE: string;
  PUBLIC_ORIGIN: string;
  REPO_URL: string;
  CHANNELS_MAX: string;
  PRECOMPUTE_PER_DAY: string;
  TRANSCRIPT_DAYS: string;

  ADMIN_TOKEN?: string;
  ANTHROPIC_API_KEY?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_TOKEN_KEY?: string;
}
