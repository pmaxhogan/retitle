import { getStore } from "../store/client.ts";
import type { PipelineOutcome, GenerateResponse } from "../types.ts";
import { runPipeline } from "../pipeline.ts";
import { isPrefix, isVideoId, sha256Hex } from "../util/hash.ts";
import { bearerToken, errorJson, json, parseIntVar, readJsonObject, sleep } from "../util/http.ts";
import { genLimits, isPublicMode, type Ctx } from "./context.ts";
import {
  beginToResponse,
  finishToResponse,
  generateJson,
  pendingJson,
  rateLimitedJson,
} from "./respond.ts";

const BODY_LIMIT = 1024;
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
  const body = await readJsonObject(c.request, BODY_LIMIT);
  if (body === null) return errorJson(400, "bad_request");
  const videoId = body["videoId"];
  if (!isVideoId(videoId)) return errorJson(400, "bad_video_id");

  const store = getStore(c.env);
  const now = c.now();
  const publicMode = isPublicMode(c.env);
  const tokenHash = await tokenHashOf(c.request);
  const begin = await store.begin({
    tokenHash,
    addressHash:
      publicMode && tokenHash === null
        ? await addressHash(c.request.headers.get("cf-connecting-ip"), now)
        : null,
    videoId,
    now,
    publicMode,
    limits: genLimits(c.env),
  });

  if (begin.kind === "inflight") {
    const settled = await waitFor(c, videoId);
    return settled === null ? pendingJson(c.now()) : generateJson(settled);
  }
  const early = beginToResponse(begin, now);
  if (early !== null) return early;

  // The caller owns this generation: it must always end in `finish`, even if we stop waiting.
  const run = (async () => {
    let outcome: PipelineOutcome;
    try {
      outcome = await runPipeline(videoId, {
        youtube: c.deps.youtube,
        llm: c.deps.llm,
        providers: c.deps.makeProviders(c.env, c.fetchFn),
        fetchFn: c.fetchFn,
        dearrowApi: c.env.DEARROW_API,
        minViews: parseIntVar(c.env.MIN_VIEWS, 0),
      });
    } catch (error) {
      outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) };
    }
    return store.finish({
      videoId,
      outcome,
      now: c.now(),
      promptVersion: c.deps.llm.PROMPT_VERSION,
    });
  })();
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
  return result === null ? pendingJson(c.now()) : finishToResponse(result);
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
