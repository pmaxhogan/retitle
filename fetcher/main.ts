import { lookup } from "node:dns";

import { Agent, fetch as poolFetch } from "undici";

import type { FetchFn } from "../src/types.ts";
import type { Config, Family } from "./lib.ts";
import { readConfig, run } from "./lib.ts";

let cfg: Config;
try {
  cfg = readConfig(process.env);
} catch (e) {
  console.error(JSON.stringify({ evt: "config_error", message: (e as Error).message }));
  process.exit(2);
}

let stopping = false;
let wake: (() => void) | null = null;

function stop(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(JSON.stringify({ evt: "signal", signal }));
  wake?.();
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

/** A sleep that ends early on a stop signal, so a long backoff does not delay shutdown. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      wake = null;
      resolve();
    }
    if (stopping) done();
    else wake = done;
  });
}

/**
 * A fetch whose connections are only ever made over one address family. It has its own
 * connection pool, so a kept-alive socket of one family is never reused for the other.
 */
function familyFetch(family: Family): FetchFn {
  let lookups = 0;
  const pool = new Agent({
    connect: {
      lookup: (hostname, options, callback) => {
        lookups++;
        lookup(hostname, { ...options, family }, callback);
      },
    },
  });
  return async (input, init) => {
    const res = await poolFetch(input, {
      ...(init as Parameters<typeof poolFetch>[1]),
      dispatcher: pool,
    });
    // No lookup means the pool connected some other way: the family was not applied.
    if (lookups === 0) throw new Error("address family not applied");
    return res as unknown as Response;
  };
}

await run(cfg, {
  fetchFn: (input, init) => fetch(input, init),
  ...(cfg.bothFamilies ? { familyFetch: { 4: familyFetch(4), 6: familyFetch(6) } } : {}),
  sleep,
  now: () => Date.now(),
  log: (line) => console.log(JSON.stringify({ t: new Date().toISOString(), ...line })),
  shouldStop: () => stopping,
});
process.exit(0);
