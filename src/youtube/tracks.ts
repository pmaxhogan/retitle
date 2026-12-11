import type { CaptionTrack } from "../types.ts";

function baseLang(code: string): string {
  return (code.split("-")[0] ?? code).toLowerCase();
}

/**
 * The spoken language is the one the auto-generated track is in. Prefer a creator-made track in
 * that language over the auto one; without an auto track, take the first manual track.
 */
export function pickTrack(tracks: CaptionTrack[]): CaptionTrack | null {
  const asr = tracks.find((t) => t.kind === "asr");
  if (!asr) return tracks.find((t) => t.kind === "manual") ?? null;
  const lang = baseLang(asr.languageCode);
  const manual = tracks.find((t) => t.kind === "manual" && baseLang(t.languageCode) === lang);
  return manual ?? asr;
}
