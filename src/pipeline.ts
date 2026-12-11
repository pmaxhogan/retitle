import { communityTitleState, type CommunityState } from "./dearrow.ts";
import type {
  CaptionTrack,
  FetchFn,
  LlmApi,
  PipelineOutcome,
  PlayerResult,
  Provider,
  TranscriptText,
  VideoInfo,
  YouTubeApi,
} from "./types.ts";

const MIN = 60;
const DAY = 86400;
/** Below this much real speech there is nothing to title from. */
export const MIN_SPEECH_CHARS = 200;

export interface PipelineDeps {
  youtube: YouTubeApi;
  llm: LlmApi;
  providers: Provider[];
  fetchFn: FetchFn;
  dearrowApi: string;
  minViews: number;
  skipCommunityCheck?: boolean;
}

export type Stopped = { reason: string; detail: string };

/** Everything steps 1-7 learn; the preview endpoint shows it, the pipeline feeds the LLM with it. */
export type Prepared =
  | {
      kind: "ready";
      community: CommunityState | "skipped";
      info: VideoInfo;
      track: CaptionTrack;
      transcript: TranscriptText;
    }
  | {
      kind: "stop";
      community: CommunityState | "skipped";
      info?: VideoInfo;
      outcome: PipelineOutcome;
    };

function none(
  reason: "community" | "ineligible" | "no_transcript" | "declined" | "failed",
  detail: string,
  retryAfterSec: number,
): PipelineOutcome {
  return { kind: "none", reason, detail, retryAfterSec };
}

function infoOf(player: PlayerResult): VideoInfo | undefined {
  return player.kind === "ok" ? player.info : undefined;
}

/** Steps 1-7: everything before the model is asked. Makes no store writes. */
export async function prepare(videoId: string, deps: PipelineDeps): Promise<Prepared> {
  const skip = deps.skipCommunityCheck === true;
  const [community, player]: [CommunityState | "skipped", PlayerResult] = await Promise.all([
    skip
      ? Promise.resolve("skipped" as const)
      : communityTitleState(videoId, deps.fetchFn, deps.dearrowApi),
    deps.youtube.fetchPlayer(videoId, deps.fetchFn),
  ]);

  // A title is never generated unless DeArrow positively said there is none.
  if (community === "yes") {
    return {
      kind: "stop",
      community,
      info: infoOf(player),
      outcome: none("community", "community_title", DAY),
    };
  }
  if (community === "unknown") {
    return {
      kind: "stop",
      community,
      info: infoOf(player),
      outcome: none("failed", "dearrow_unreachable", 5 * MIN),
    };
  }

  if (player.kind === "bot_check") return { kind: "stop", community, outcome: { kind: "blocked" } };
  if (player.kind === "error") {
    return { kind: "stop", community, outcome: { kind: "error", message: player.message } };
  }
  if (player.kind === "unavailable") {
    return {
      kind: "stop",
      community,
      outcome: none("ineligible", player.status, 7 * DAY),
    };
  }

  const info = player.info;
  const eligibility = deps.youtube.checkEligibility(info, { minViews: deps.minViews });
  if (!eligibility.eligible) {
    return {
      kind: "stop",
      community,
      info,
      outcome: none("ineligible", eligibility.reason, eligibility.retryAfterSec),
    };
  }

  const track = deps.youtube.pickTrack(info.captionTracks);
  if (track === null) {
    return { kind: "stop", community, info, outcome: none("no_transcript", "no_track", 15 * MIN) };
  }

  const fetched = await deps.youtube.fetchTranscript(track, deps.fetchFn);
  if (fetched.kind === "empty") {
    return {
      kind: "stop",
      community,
      info,
      outcome: none("no_transcript", "empty_track", 15 * MIN),
    };
  }
  if (fetched.kind === "error") {
    return { kind: "stop", community, info, outcome: { kind: "error", message: fetched.message } };
  }

  const transcript = deps.youtube.buildTranscriptText(fetched.segments, info.lengthSeconds);
  if (transcript.speechChars < MIN_SPEECH_CHARS) {
    return {
      kind: "stop",
      community,
      info,
      outcome: none("declined", "thin_transcript", 30 * DAY),
    };
  }
  return { kind: "ready", community, info, track, transcript };
}

/** Turns a video id into a verdict. Never throws for upstream failures; callers still guard. */
export async function runPipeline(videoId: string, deps: PipelineDeps): Promise<PipelineOutcome> {
  const started = Date.now();
  let outcome: PipelineOutcome;
  let provider: string | undefined;
  let model: string | undefined;
  let track: string | undefined;
  let chars: number | undefined;

  try {
    const prepared = await prepare(videoId, deps);
    if (prepared.kind === "stop") {
      outcome = prepared.outcome;
    } else {
      const { info, transcript } = prepared;
      track = prepared.track.kind;
      chars = transcript.text.length;
      const result = await deps.llm.generateTitle(
        {
          transcript: transcript.text,
          sampled: transcript.sampled,
          language: prepared.track.languageCode,
          lengthSeconds: info.lengthSeconds,
          originalTitle: info.title,
          channel: info.author,
          keywords: info.keywords,
          description: info.shortDescription,
        },
        deps.providers,
      );
      if (result.kind === "ok") {
        provider = result.provider;
        model = result.model;
        outcome = {
          kind: "ok",
          title: result.title,
          language: prepared.track.languageCode,
          provider: result.provider,
          model: result.model,
          track: prepared.track.kind,
        };
      } else if (result.kind === "declined") {
        provider = result.provider;
        model = result.model;
        outcome = none("declined", result.reason, 30 * DAY);
      } else {
        outcome = none("failed", result.message, 5 * MIN);
      }
    }
  } catch (error) {
    outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }

  logRun(outcome, Date.now() - started, { provider, model, track, chars });
  return outcome;
}

function logRun(
  outcome: PipelineOutcome,
  ms: number,
  extra: { provider?: string; model?: string; track?: string; chars?: number },
): void {
  // No video id and no free text: the log line is grouped with the request that caused it,
  // so anything naming a video would be tied to a caller.
  console.log(
    JSON.stringify({
      evt: "generate",
      outcome: outcome.kind,
      reason: outcome.kind === "none" ? outcome.reason : undefined,
      ms,
      provider: extra.provider,
      model: extra.model,
      track: extra.track,
      chars: extra.chars,
    }),
  );
}
