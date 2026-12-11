import type { NoneReason } from "../types.ts";

const MIN = 60;
const HOUR = 3600;
const DAY = 86400;

/** Wait before asking again, by how many generation attempts a video has used up. */
const LADDER = [15 * MIN, HOUR, 6 * HOUR, DAY, 7 * DAY];
/** After a thrown error the first retry comes sooner, then the same climb. */
const ERROR_LADDER = [5 * MIN, ...LADDER];

function rung(ladder: number[], attempts: number): number {
  const index = Math.min(Math.max(attempts, 1), ladder.length) - 1;
  return ladder[index] ?? ladder[ladder.length - 1] ?? 0;
}

/** Seconds to wait for a stored "none" verdict; only transient reasons climb the ladder. */
export function noneBackoff(reason: NoneReason, attempts: number): number {
  return reason === "no_transcript" || reason === "failed" ? rung(LADDER, attempts) : 0;
}

export function errorBackoff(attempts: number): number {
  return rung(ERROR_LADDER, attempts);
}

const BREAKER_BASE = 5 * MIN;
const BREAKER_MAX = HOUR;

/** How long the breaker stays open after the nth consecutive block (1-based). */
export function breakerDuration(consecutive: number): number {
  const doublings = Math.max(consecutive, 1) - 1;
  return Math.min(BREAKER_BASE * 2 ** Math.min(doublings, 10), BREAKER_MAX);
}
