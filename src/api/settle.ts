import type { Env } from "../env.ts";
import { getStore } from "../store/client.ts";
import type { FinishResult, WantedOrigin } from "../store/types.ts";
import type { PipelineDeps } from "../pipeline.ts";
import type { PipelineOutcome, RunRecord, TitleSource } from "../types.ts";
import { parseIntVar } from "../util/http.ts";
import { clockSeconds, resolveFetch, type Deps } from "./context.ts";

/**
 * Runs one generation for a caller that already owns the video (`begin`/`beginSupply` said
 * go, or the tick leased it) and always ends in `finish`, even when the pipeline throws.
 */
export async function settle(
  env: Env,
  deps: Deps,
  videoId: string,
  source: TitleSource,
  run: (pipeline: PipelineDeps) => Promise<PipelineOutcome>,
  caller: {
    canSupply?: boolean;
    unconfirmed?: boolean;
    /** The supply came from a supplier (a phone), not from a fetcher. */
    supplier?: boolean;
    origin?: WantedOrigin;
  } = {},
): Promise<FinishResult> {
  const fetchFn = resolveFetch(deps);
  let outcome: PipelineOutcome;
  const probe = { playerOk: false };
  const trace: { run?: RunRecord } = {};
  try {
    outcome = await run({
      youtube: deps.youtube,
      llm: deps.llm,
      providers: deps.makeProviders(env, fetchFn),
      fetchFn,
      dearrowApi: env.DEARROW_API,
      minViews: parseIntVar(env.MIN_VIEWS, 0),
      probe,
      trace,
    });
  } catch (error) {
    outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
  // A phone that did not say whether a short video is a Short settles nothing: the video is
  // kept for an hour and stays queued, so that a fetcher, which sees the shape, decides.
  const shapeUnknown =
    caller.supplier === true &&
    outcome.kind === "none" &&
    outcome.reason === "ineligible" &&
    outcome.detail === "shape_unknown";
  // A phone that found no caption track may only have found none it can use: its reader and
  // the server's can differ. The fetcher, which reads the track list as the server does, decides.
  const trackUnknown =
    caller.supplier === true &&
    outcome.kind === "none" &&
    outcome.reason === "no_transcript" &&
    outcome.detail === "no_track";
  return getStore(env).finish({
    videoId,
    outcome,
    now: clockSeconds(deps),
    promptVersion: deps.llm.PROMPT_VERSION,
    source,
    wantedMax: parseIntVar(env.WANTED_MAX, 5000),
    canSupply: caller.canSupply === true,
    unconfirmed: caller.unconfirmed === true || shapeUnknown || trackUnknown,
    playerOk: probe.playerOk,
    origin: caller.origin,
    run: trace.run,
  });
}
