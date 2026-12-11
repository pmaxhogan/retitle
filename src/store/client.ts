import type { Env } from "../env.ts";

/** The single Durable Object that holds all state. */
export function getStore(env: Env) {
  return env.STORE.get(env.STORE.idFromName("v1"));
}

export type StoreStub = ReturnType<typeof getStore>;
