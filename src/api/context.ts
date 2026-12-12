import type { Env } from "../env.ts";
import type { ProviderConfig } from "../llm/index.ts";
import type { GenLimits } from "../store/types.ts";
import type { FetchFn, LlmApi, Provider, YouTubeApi } from "../types.ts";
import { parseIntVar, parsePositiveDecimalVar } from "../util/http.ts";
import type { JwksSource } from "./access.ts";

/** Everything the handlers need from the outside; tests pass fakes. */
export interface Deps {
  youtube: YouTubeApi;
  llm: LlmApi;
  makeProviders: (cfg: ProviderConfig, fetchFn: FetchFn) => Provider[];
  fetchFn?: FetchFn;
  /** Milliseconds since the epoch. */
  now?: () => number;
  timing?: Partial<Timing>;
  jwks?: JwksSource;
}

export interface Timing {
  /** How long a generate request waits for its own pipeline before answering "pending". */
  generateWaitMs: number;
  /** How long it waits on someone else's generation of the same video. */
  inflightWaitMs: number;
  inflightPollMs: number;
}

export const DEFAULT_TIMING: Timing = {
  generateWaitMs: 12_000,
  inflightWaitMs: 8_000,
  inflightPollMs: 500,
};

export interface Ctx {
  request: Request;
  url: URL;
  env: Env;
  exec: ExecutionContext;
  deps: Deps;
  fetchFn: FetchFn;
  timing: Timing;
  /** Unix seconds. */
  now(): number;
}

/** The injected fetch, or the global one wrapped so it keeps its binding. */
export function resolveFetch(deps: Deps): FetchFn {
  return deps.fetchFn ?? ((input, init) => fetch(input, init));
}

/** Unix seconds from the injected clock. */
export function clockSeconds(deps: Deps): number {
  return Math.floor((deps.now ?? Date.now)() / 1000);
}

export function makeCtx(request: Request, env: Env, exec: ExecutionContext, deps: Deps): Ctx {
  return {
    request,
    url: new URL(request.url),
    env,
    exec,
    deps,
    fetchFn: resolveFetch(deps),
    timing: { ...DEFAULT_TIMING, ...deps.timing },
    now: () => clockSeconds(deps),
  };
}

export function isPublicMode(env: Env): boolean {
  return env.PUBLIC_MODE === "true";
}

export function genLimits(env: Env): GenLimits {
  return {
    genPerMin: parseIntVar(env.GEN_PER_TOKEN_PER_MIN, 30),
    genPerDay: parseIntVar(env.GEN_PER_TOKEN_PER_DAY, 2000),
    publicGenPerAddressPerDay: parseIntVar(env.PUBLIC_GEN_PER_ADDRESS_PER_DAY, 40),
    ytFetchPerMin: parseIntVar(env.YT_FETCH_PER_MIN, 6),
    dailyGenBudget: parseIntVar(env.DAILY_GEN_BUDGET, 3000),
    dailyHaikuUsdCap: parsePositiveDecimalVar(env.DAILY_HAIKU_USD_CAP, 3),
    supplyPerMin: parseIntVar(env.SUPPLY_PER_TOKEN_PER_MIN, 20),
    supplyPerDay: parseIntVar(env.SUPPLY_PER_TOKEN_PER_DAY, 1000),
    wantedMax: parseIntVar(env.WANTED_MAX, 5000),
  };
}
