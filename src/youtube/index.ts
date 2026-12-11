import type { YouTubeApi } from "../types.ts";
import { checkEligibility } from "./eligibility.ts";
import { fetchPlayer } from "./player.ts";
import { buildTranscriptText } from "./text.ts";
import { pickTrack } from "./tracks.ts";
import { fetchTranscript } from "./transcript.ts";

export { buildTranscriptText, checkEligibility, fetchPlayer, fetchTranscript, pickTrack };

export const youtube: YouTubeApi = {
  fetchPlayer,
  checkEligibility,
  pickTrack,
  fetchTranscript,
  buildTranscriptText,
};
