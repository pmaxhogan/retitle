import { getStore } from "../store/client.ts";
import { runPipeline, runSupplied } from "../pipeline.ts";
import type { BeginResult, SupplyBeginResult } from "../store/types.ts";
import type { GenerateResponse, SupplyData } from "../types.ts";
import { isPrefix, isVideoId, sha256Hex } from "../util/hash.ts";
import { bearerToken, errorJson, json, parseIntVar, readBounded, sleep } from "../util/http.ts";
import { genLimits, isPublicMode, type Ctx } from "./context.ts";
import { beginToResponse, generateJson, pendingJson, rateLimitedJson } from "./respond.ts";
import { settle } from "./settle.ts";
import { parseSupply } from "./supply.ts";

/** A plain generate request. */
const BODY_LIMIT = 1024;
/** A request carrying a supply. */
const SUPPLY_BODY_LIMIT = 2 * 1024 * 1024;
const MAX_WANTED_LIMIT = 20;
const ADDRESS_LABEL = "retitle-address-v1";

async function tokenHashOf(request: Request): Promise<string | null> {
  const token = bearerToken(request);
  return token === null ? null : sha256Hex(token);
}

export function health(c: Ctx): Response {
  return json({
    ok: true,
    version: c.env.CF_VERSION_METADATA?.id ?? "dev",
    promptVersion: c.deps.llm.PROMPT_VERSION,
  });
}

export async function lookup(c: Ctx, prefix: string): Promise<Response> {
  if (!isPrefix(prefix)) return errorJson(400, "bad_prefix");
  const now = c.now();
  const result = await getStore(c.env).lookup({
    tokenHash: await tokenHashOf(c.request),
    prefix,
    now,
    publicMode: isPublicMode(c.env),
    readsPerMin: parseIntVar(c.env.READS_PER_TOKEN_PER_MIN, 600),
  });
  if (result.auth === "unauthorized") return errorJson(401, "unauthorized");
  if (result.auth === "rate_limited") return rateLimitedJson(60 - (now % 60));
  return json({ v: 1, entries: result.entries }, 200, { "cache-control": "private, max-age=60" });
}

/** Salted daily hash: lets the public limit work without ever keeping an address. */
export async function addressHash(ip: string | null, now: number): Promise<string | null> {
  if (ip === null || ip === "") return null;
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  return (await sha256Hex(`${ip}|${day}|${ADDRESS_LABEL}`)).slice(0, 16);
}

export async function generate(c: Ctx): Promise<Response> {
  const read = await readBounded(c.request, SUPPLY_BODY_LIMIT);
  if (read === "too_large") return errorJson(413, "too_large");
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return errorJson(400, "bad_request");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return errorJson(400, "bad_request");
  }
  const fields = body as Record<string, unknown>;
  const videoId = fields["videoId"];
  if (!isVideoId(videoId)) return errorJson(400, "bad_video_id");

  // Only a supply may be large; a plain request is a few dozen bytes.
  let supply: SupplyData | null = null;
  if (fields["supply"] !== undefined) {
    supply = parseSupply(fields["supply"]);
    if (supply === null) return errorJson(400, "bad_supply");
  } else if (read.text.length > BODY_LIMIT) {
    return errorJson(400, "bad_request");
  }

  const store = getStore(c.env);
  const now = c.now();
  const publicMode = isPublicMode(c.env);
  const tokenHash = await tokenHashOf(c.request);
  const limits = genLimits(c.env);
  let begin: BeginResult | SupplyBeginResult | null = null;
  if (supply !== null) {
    const asked = await store.beginSupply({ tokenHash, videoId, now, publicMode, limits });
    // The server is not waiting for this video: the supply is ignored, the request is plain.
    if (asked.kind === "plain") supply = null;
    else begin = asked;
  }
  if (begin === null) {
    begin = await store.begin({
      tokenHash,
      addressHash:
        publicMode && tokenHash === null
          ? await addressHash(c.request.headers.get("cf-connecting-ip"), now)
          : null,
      videoId,
      now,
      publicMode,
      limits,
    });
  }

  if (begin.kind === "inflight") {
    const settled = await waitFor(c, videoId);
    return settled === null ? pendingJson(c.now()) : generateJson(settled);
  }
  if (begin.kind !== "go") return beginToResponse(begin, now);

  // The caller owns this generation: it must always end in `finish`, even if we stop waiting.
  const supplied = supply;
  const caller =
    "role" in begin
      ? // A supplier's word that a video is gone is only a hint; a fetcher's is final.
        {
          unconfirmed: supplied?.unavailable === true && begin.role === "supplier",
          supplier: begin.role === "supplier",
        }
      : { canSupply: begin.canSupply };
  const run = settle(
    c.env,
    c.deps,
    videoId,
    supplied === null ? "server" : "supplied",
    (pipeline) =>
      supplied === null ? runPipeline(videoId, pipeline) : runSupplied(videoId, supplied, pipeline),
    caller,
  );
  c.exec.waitUntil(
    run.then(
      () => undefined,
      (error: unknown) => {
        console.error(
          JSON.stringify({
            evt: "finish_failed",
            message: error instanceof Error ? error.message : "unknown",
          }),
        );
      },
    ),
  );

  const result = await Promise.race([run, sleep(c.timing.generateWaitMs).then(() => null)]);
  return result === null ? pendingJson(c.now()) : generateJson(result);
}

/** GET /v1/wanted: videos the server could not read, reserved for a fetcher. */
export async function wanted(c: Ctx): Promise<Response> {
  const asked = Number(c.url.searchParams.get("limit") ?? "");
  const limit = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, MAX_WANTED_LIMIT) : 5;
  const now = c.now();
  const leased = await getStore(c.env).leaseWanted({
    tokenHash: await tokenHashOf(c.request),
    limit,
    now,
  });
  if (leased.auth === "unauthorized") return errorJson(401, "unauthorized");
  if (leased.auth === "forbidden") return errorJson(403, "forbidden");
  return json({ videos: leased.videos, retryAfter: leased.videos.length > 0 ? now : now + 60 });
}

/** Polls for someone else's generation of the same video to land. */
async function waitFor(c: Ctx, videoId: string): Promise<GenerateResponse | null> {
  const store = getStore(c.env);
  const deadline = Date.now() + c.timing.inflightWaitMs;
  for (;;) {
    await sleep(c.timing.inflightPollMs);
    const found = await store.peek(videoId, c.now());
    if (found !== null) return found;
    if (Date.now() >= deadline) return null;
  }
}
