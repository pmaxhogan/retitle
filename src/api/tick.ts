import type { Env } from "../env.ts";
import { tickPrecompute } from "../precompute/index.ts";
import { runPipeline } from "../pipeline.ts";
import { getStore } from "../store/client.ts";
import { genLimits, type Deps } from "./context.ts";
import { makePrecomputeDeps, precomputeEnabled } from "./precompute.ts";
import { settle } from "./settle.ts";

/** Videos the server reads itself per minute. YouTube is paced gently on purpose. */
export const TICK_BATCH = 2;

/**
 * One cron tick: retry videos the server could not read, when YouTube lets it. The same code
 * path as a generate request, minus the caller. Other scheduled work can add steps here.
 */
export async function runTick(env: Env, deps: Deps, now: number): Promise<void> {
  const store = getStore(env);
  if (precomputeEnabled(env)) {
    try {
      // Logs its own counts (when any is non-zero); a failure here must not stop the server batch.
      await tickPrecompute(makePrecomputeDeps(env, deps));
    } catch (error) {
      console.error(
        JSON.stringify({
          evt: "precompute_tick_failed",
          message: error instanceof Error ? error.message : "unknown",
        }),
      );
    }
  }
  const ids = await store.serverBatch(now, TICK_BATCH, genLimits(env));
  for (const [index, videoId] of ids.entries()) {
    const result = await settle(env, deps, videoId, "server", (pipeline) =>
      runPipeline(videoId, pipeline),
    );
    if (result.status === "need") {
      // Blocked again: the breaker is open, so hand the rest back unread.
      await store.release(ids.slice(index + 1), now);
      return;
    }
  }
}
