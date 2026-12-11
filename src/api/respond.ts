import type { BeginResult, FinishResult } from "../store/types.ts";
import type { GenerateResponse } from "../types.ts";
import { errorJson, json } from "../util/http.ts";

/** Seconds a client should wait before looking a still-running generation up again. */
export const PENDING_RETRY_SEC = 10;

function retryHeader(seconds: number): Record<string, string> {
  return { "retry-after": String(Math.max(1, Math.ceil(seconds))) };
}

export function generateJson(response: GenerateResponse): Response {
  return json(response, response.status === "pending" ? 202 : 200);
}

export function pendingJson(now: number): Response {
  return generateJson({ status: "pending", retryAfter: now + PENDING_RETRY_SEC });
}

export function rateLimitedJson(retryAfterSec: number): Response {
  return errorJson(429, "rate_limited", retryHeader(retryAfterSec));
}

export function pausedJson(retryAfterSec: number): Response {
  return errorJson(503, "paused", retryHeader(retryAfterSec));
}

/** A finished generation as the client sees it. */
export function finishToResponse(result: FinishResult): Response {
  return result.kind === "paused"
    ? pausedJson(result.retryAfterSec)
    : generateJson(result.response);
}

/** The answer for a `begin` verdict that needs no generation, or null when the caller owns it. */
export function beginToResponse(result: BeginResult, now: number): Response | null {
  switch (result.kind) {
    case "unauthorized":
      return errorJson(401, "unauthorized");
    case "rate_limited":
      return rateLimitedJson(result.retryAfterSec);
    case "paused":
      return pausedJson(result.retryAfterSec);
    case "cached":
      return generateJson(result.response);
    case "inflight":
      return pendingJson(now);
    case "go":
      return null;
  }
}
