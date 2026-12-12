import { shortState } from "./youtube/eligibility.ts";
import { communityTitleState, type CommunityState } from "./dearrow.ts";
import type {
  CaptionTrack,
  FetchFn,
  LlmApi,
  PipelineOutcome,
  PlayerResult,
  Provider,
  RunRecord,
  SuppliedVideo,
  SupplyData,
  TitleSource,
  TranscriptSegment,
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
  /** Set by `prepare` when YouTube answered the player request (anything but a bot check or error). */
  probe?: { playerOk: boolean };
  /** Filled in when the run ends, for the operator's console. */
  trace?: { run?: RunRecord };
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
      /** The video passed the eligibility check (it is public), so its details may be kept. */
      cleared?: true;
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

  if (deps.probe !== undefined) {
    deps.probe.playerOk = player.kind === "ok" || player.kind === "unavailable";
  }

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
  if (track === null) return noTranscript(community, info, "no_track");

  const fetched = await deps.youtube.fetchTranscript(track, deps.fetchFn);
  if (fetched.kind === "empty") return noTranscript(community, info, "empty_track");
  if (fetched.kind === "error") {
    return {
      kind: "stop",
      community,
      info,
      outcome: { kind: "error", message: fetched.message },
      cleared: true,
    };
  }

  return fromSegments(community, info, track, fetched.segments, deps);
}

/** An eligible video with no usable captions. */
function noTranscript(
  community: CommunityState | "skipped",
  info: VideoInfo,
  detail: "no_track" | "empty_track",
): Prepared {
  return {
    kind: "stop",
    community,
    info,
    outcome: none("no_transcript", detail, 15 * MIN),
    cleared: true,
  };
}

/** Step 7, shared by the server's own reads and supplied data: is there enough speech? */
function fromSegments(
  community: CommunityState | "skipped",
  info: VideoInfo,
  track: CaptionTrack,
  segments: TranscriptSegment[],
  deps: PipelineDeps,
): Prepared {
  const transcript = deps.youtube.buildTranscriptText(segments, info.lengthSeconds);
  if (transcript.speechChars < MIN_SPEECH_CHARS) {
    return {
      kind: "stop",
      community,
      info,
      outcome: none("declined", "thin_transcript", 30 * DAY),
      cleared: true,
    };
  }
  return { kind: "ready", community, info, track, transcript };
}

function infoFromSupply(videoId: string, video: SuppliedVideo, track: SupplyTrack): VideoInfo {
  return {
    videoId,
    title: video.title,
    author: video.author,
    channelId: video.channelId,
    lengthSeconds: video.lengthSeconds,
    viewCount: video.viewCount,
    keywords: video.keywords,
    shortDescription: video.shortDescription,
    isLive: video.isLive,
    isLiveContent: video.isLiveContent,
    isUpcoming: video.isUpcoming,
    isPrivate: video.isPrivate,
    isCrawlable: video.isCrawlable,
    musicVideoType: video.musicVideoType,
    // A supplier that did not say leaves a short video's shape unknown; a long one is no Short.
    isShort: video.isShort ?? shortState(video.lengthSeconds, null),
    // The supplier read the track itself; there is no URL for the server to fetch.
    captionTracks: track === null ? [] : [{ baseUrl: "", ...track }],
  };
}

type SupplyTrack = { languageCode: string; kind: "asr" | "manual" } | null;

/**
 * The same steps as `prepare`, with the YouTube reads replaced by what a supplier sent.
 * DeArrow is still asked, and a title is still never generated unless it positively says none.
 */
export async function prepareSupplied(
  videoId: string,
  supply: SupplyData,
  deps: PipelineDeps,
): Promise<Prepared> {
  const community = await communityTitleState(videoId, deps.fetchFn, deps.dearrowApi);
  if (community === "yes") {
    return { kind: "stop", community, outcome: none("community", "community_title", DAY) };
  }
  if (community === "unknown") {
    return {
      kind: "stop",
      community,
      outcome: none("failed", "dearrow_unreachable", 5 * MIN),
    };
  }
  if (supply.unavailable === true) {
    return { kind: "stop", community, outcome: none("ineligible", "unavailable", 7 * DAY) };
  }

  const info = infoFromSupply(videoId, supply.video, supply.track);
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
  if (track === null) return noTranscript(community, info, "no_track");
  if (supply.segments.length === 0) return noTranscript(community, info, "empty_track");
  return fromSegments(community, info, track, supply.segments, deps);
}

/** Turns a video id into a verdict. Never throws for upstream failures; callers still guard. */
export function runPipeline(videoId: string, deps: PipelineDeps): Promise<PipelineOutcome> {
  return conclude("server", () => prepare(videoId, deps), deps);
}

/** The same verdict from data a supplier sent instead of the server's own YouTube reads. */
export function runSupplied(
  videoId: string,
  supply: SupplyData,
  deps: PipelineDeps,
): Promise<PipelineOutcome> {
  return conclude("supplied", () => prepareSupplied(videoId, supply, deps), deps);
}

async function conclude(
  source: TitleSource,
  run: () => Promise<Prepared>,
  deps: PipelineDeps,
): Promise<PipelineOutcome> {
  const started = Date.now();
  let outcome: PipelineOutcome;
  let provider: string | undefined;
  let model: string | undefined;
  let track: string | undefined;
  let chars: number | undefined;
  const record: RunRecord = { msTotal: 0, msRead: 0, community: "unknown" };

  try {
    const prepared = await run();
    record.msRead = Date.now() - started;
    record.community = prepared.community;
    // Details are kept only once the video is known to be public.
    const info = prepared.kind === "ready" || prepared.cleared === true ? prepared.info : undefined;
    if (info !== undefined) {
      record.video = {
        title: info.title,
        channel: info.author,
        channelId: info.channelId,
        lengthSeconds: info.lengthSeconds,
        viewCount: info.viewCount,
      };
    }
    if (prepared.kind === "stop") {
      outcome = prepared.outcome;
    } else {
      const { transcript } = prepared;
      track = prepared.track.kind;
      chars = transcript.text.length;
      record.transcript = {
        text: transcript.text,
        speechChars: transcript.speechChars,
        sampled: transcript.sampled,
        language: prepared.track.languageCode,
        track: prepared.track.kind,
      };
      const asked = Date.now();
      const result = await deps.llm.generateTitle(
        {
          transcript: transcript.text,
          sampled: transcript.sampled,
          language: prepared.track.languageCode,
          lengthSeconds: prepared.info.lengthSeconds,
          originalTitle: prepared.info.title,
          channel: prepared.info.author,
          keywords: prepared.info.keywords,
          description: prepared.info.shortDescription,
        },
        deps.providers,
      );
      record.msLlm = Date.now() - asked;
      const last = result.steps?.[result.steps.length - 1];
      if (result.kind !== "error") {
        provider = result.provider;
        model = result.model;
      }
      record.llm = {
        provider: provider ?? last?.provider,
        model: model ?? last?.model,
        attempts: result.attempts,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        steps: result.steps,
      };
      if (result.kind === "ok") {
        outcome = {
          kind: "ok",
          title: result.title,
          language: prepared.track.languageCode,
          provider: result.provider,
          model: result.model,
          track: prepared.track.kind,
        };
      } else if (result.kind === "declined") {
        outcome = none("declined", result.reason, 30 * DAY);
      } else {
        outcome = none("failed", result.message, 5 * MIN);
      }
    }
  } catch (error) {
    outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }

  record.msTotal = Date.now() - started;
  if (record.msRead === 0) record.msRead = record.msTotal;
  if (deps.trace !== undefined) deps.trace.run = record;
  logRun(outcome, record.msTotal, { source, provider, model, track, chars });
  return outcome;
}

function logRun(
  outcome: PipelineOutcome,
  ms: number,
  extra: { source: TitleSource; provider?: string; model?: string; track?: string; chars?: number },
): void {
  // No video id and no free text: the log line is grouped with the request that caused it,
  // so anything naming a video would be tied to a caller.
  console.log(
    JSON.stringify({
      evt: "generate",
      source: extra.source,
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
