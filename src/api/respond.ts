import type { BeginResult, SupplyBeginResult } from "../store/types.ts";
import type { GenerateResponse } from "../types.ts";
import { errorJson, json } from "../util/http.ts";

/** Seconds a client should wait before looking a still-running generation up again. */
export const PENDING_RETRY_SEC = 10;

function retryHeader(seconds: number): Record<string, string> {
  return { "retry-after": String(Math.max(1, Math.ceil(seconds))) };
}

/** ok, none and need are answers (200); pending is "come back later" (202). */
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

/** The answer for a `begin` verdict that is not "go": the caller does not own the generation. */
export function beginToResponse(
  result: Exclude<BeginResult | SupplyBeginResult, { kind: "go" }>,
  now: number,
): Response {
  switch (result.kind) {
    case "unauthorized":
      return errorJson(401, "unauthorized");
    case "forbidden":
      return errorJson(403, "supply_not_allowed");
    case "rate_limited":
      return rateLimitedJson(result.retryAfterSec);
    case "paused":
      return pausedJson(result.retryAfterSec);
    case "need":
      return generateJson({ status: "need", retryAfter: now + result.retryAfterSec });
    case "cached":
      return generateJson(result.response);
    case "inflight":
      return pendingJson(now);
  }
}
