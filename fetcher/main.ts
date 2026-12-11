import type { Config } from "./lib.ts";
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

await run(cfg, {
  fetchFn: (input, init) => fetch(input, init),
  sleep,
  now: () => Date.now(),
  log: (line) => console.log(JSON.stringify({ t: new Date().toISOString(), ...line })),
  shouldStop: () => stopping,
});
process.exit(0);
