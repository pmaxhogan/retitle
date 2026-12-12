import { env as rawEnv } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";

import type { Deps } from "../../src/api/context.ts";
import type { Env } from "../../src/env.ts";
import { createHandler } from "../../src/index.ts";
import { getStore } from "../../src/store/client.ts";
import type { GenLimits } from "../../src/store/types.ts";
import { sha256Hex } from "../../src/util/hash.ts";
import { dearrowFetch, fakeLlm, fakeYouTube, PROVIDER } from "../unit/core/fakes.ts";

export const env = rawEnv as unknown as Env;

/** Start of a UTC day plus 1 h 5 s, so minute and day windows are far from their edges. */
export const DAY_START = 1_728_000_000;
export const NOW = DAY_START + 3605;

export const LIMITS: GenLimits = {
  genPerMin: 100,
  genPerDay: 1000,
  publicGenPerAddressPerDay: 100,
  ytFetchPerMin: 1000,
  dailyGenBudget: 100_000,
  dailyHaikuUsdCap: 3,
  supplyPerMin: 100,
  supplyPerDay: 1000,
  wantedMax: 5000,
};

export const store = () => getStore(env);

export async function newToken(
  label = "test",
  role: "reader" | "supplier" | "fetcher" = "supplier",
): Promise<{ id: string; token: string; hash: string }> {
  const made = await store().createToken(label, NOW, role);
  return { ...made, hash: await sha256Hex(made.token) };
}

export function beginArgs(videoId: string, over: Record<string, unknown> = {}) {
  return {
    tokenHash: null as string | null,
    addressHash: null as string | null,
    videoId,
    now: NOW,
    publicMode: true,
    limits: LIMITS,
    ...over,
  };
}

/** Finds two distinct ids whose SHA-256 shares the first four hex characters. */
export async function collidingIds(): Promise<[string, string, string]> {
  const seen = new Map<string, string>();
  for (let i = 0; i < 100_000; i++) {
    const id = `vid${String(i).padStart(8, "0")}`;
    const prefix = (await sha256Hex(id)).slice(0, 4);
    const earlier = seen.get(prefix);
    if (earlier !== undefined) return [earlier, id, prefix];
    seen.set(prefix, id);
  }
  throw new Error("no collision found");
}

export interface Harness {
  deps: Deps;
  youtube: ReturnType<typeof fakeYouTube>;
  llm: ReturnType<typeof fakeLlm>;
  dearrow: ReturnType<typeof dearrowFetch>;
}

export function harness(over: Partial<Deps> = {}): Harness {
  const youtube = fakeYouTube();
  const llm = fakeLlm();
  const dearrow = dearrowFetch(404);
  return {
    youtube,
    llm,
    dearrow,
    deps: {
      youtube,
      llm,
      makeProviders: () => [PROVIDER],
      fetchFn: dearrow.fetchFn,
      now: () => NOW * 1000,
      timing: { generateWaitMs: 2000, inflightWaitMs: 300, inflightPollMs: 10 },
      ...over,
    },
  };
}

export interface Call {
  res: Response;
  /** Resolves when everything the request handed to waitUntil has finished. */
  settled: () => Promise<void>;
}

export async function call(
  deps: Deps,
  request: Request,
  envOver: Record<string, string> = {},
): Promise<Call> {
  const ctx = createExecutionContext();
  const bound = { ...env, ...envOver } as Env;
  const res = await createHandler(deps).fetch!(request as never, bound, ctx);
  return { res, settled: () => waitOnExecutionContext(ctx) };
}

export const url = (path: string) => `https://retitle.test${path}`;

export function get(path: string, token?: string, headers: Record<string, string> = {}): Request {
  return new Request(url(path), {
    headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
  });
}

export function send(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
  headers: Record<string, string> = {},
): Request {
  return new Request(url(path), {
    method,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
  });
}

/** Every stored value in every table, as one string, for privacy checks. */
export async function dumpStore(): Promise<string> {
  const { runInDurableObject } = await import("cloudflare:test");
  return runInDurableObject(store(), (_instance, state) => {
    const parts: string[] = [];
    for (const table of ["titles", "tokens", "wanted", "counters", "kv", "runs"]) {
      parts.push(JSON.stringify(state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()));
    }
    return parts.join("\n");
  });
}
