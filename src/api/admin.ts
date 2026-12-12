import { getStore } from "../store/client.ts";
import { prepare, runPipeline, type Prepared, type PipelineDeps } from "../pipeline.ts";
import type { LlmOutcome, Provider, TitleRequest } from "../types.ts";
import { isVideoId, safeEqual } from "../util/hash.ts";
import { bearerToken, errorJson, json, parseIntVar, readJsonObject, sleep } from "../util/http.ts";
import { parseVideoRef } from "../util/video-ref.ts";
import { accessConfigured, verifyAccess } from "./access.ts";
import { adminPage } from "./admin-page.ts";
import { genLimits, type Ctx } from "./context.ts";
import { PENDING_RETRY_SEC } from "./respond.ts";
import { settle } from "./settle.ts";

const BODY_LIMIT = 4096;
const LABEL_MAX = 80;
const MAX_MODELS = 8;
// Workers AI ids (@cf/..., @hf/...) or an Anthropic model id (claude-...).
const MODEL_RE = /^(?:@(?:cf|hf)\/[A-Za-z0-9._/-]{1,120}|claude-[a-z0-9.-]{1,60})$/;

function adminTokenConfigured(c: Ctx): boolean {
  return (c.env.ADMIN_TOKEN ?? "") !== "";
}

/** The admin surface exists only when at least one way to authenticate is configured. */
export function adminEnabled(c: Ctx): boolean {
  return adminTokenConfigured(c) || accessConfigured(c.env);
}

async function authorized(c: Ctx): Promise<boolean> {
  const bearer = bearerToken(c.request);
  if (
    bearer !== null &&
    adminTokenConfigured(c) &&
    (await safeEqual(bearer, c.env.ADMIN_TOKEN ?? ""))
  ) {
    return true;
  }
  return accessConfigured(c.env)
    ? verifyAccess(c.request, c.env, { jwks: c.deps.jwks, nowMs: c.now() * 1000 })
    : false;
}

/** Routes everything under /admin. `path` is the part after "/admin". */
export async function admin(c: Ctx, path: string): Promise<Response> {
  if (!adminEnabled(c)) return errorJson(404, "not_found");
  const method = c.request.method;

  // The page itself is static and carries no data; its calls below are what need credentials.
  if (path === "" || path === "/") {
    if (method !== "GET") return errorJson(405, "method_not_allowed", { allow: "GET" });
    const nonce = crypto.randomUUID();
    return new Response(adminPage(nonce), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        // no-transform: a proxy in front (Cloudflare's analytics, for one) may not add a script.
        "cache-control": "no-store, no-transform",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'`,
      },
    });
  }

  if (!(await authorized(c))) return errorJson(401, "unauthorized");
  const store = getStore(c.env);
  const now = c.now();

  if (path === "/api/tokens") {
    if (method === "GET") return json({ tokens: await store.listTokens() });
    if (method === "POST") {
      const body = await readJsonObject(c.request, BODY_LIMIT);
      const label = typeof body?.["label"] === "string" ? body["label"].trim() : "";
      if (label === "" || label.length > LABEL_MAX) return errorJson(400, "bad_label");
      const role = body?.["role"] === undefined ? "reader" : body["role"];
      if (role !== "reader" && role !== "supplier" && role !== "fetcher") {
        return errorJson(400, "bad_role");
      }
      const made = await store.createToken(label, now, role);
      return json({ id: made.id, label, role, token: made.token }, 201);
    }
    return errorJson(405, "method_not_allowed", { allow: "GET, POST" });
  }

  const tokenRoute = /^\/api\/tokens\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (tokenRoute !== null) {
    const id = tokenRoute[1] ?? "";
    if (method === "PATCH") {
      const body = await readJsonObject(c.request, BODY_LIMIT);
      const role = body?.["role"];
      if (role !== "reader" && role !== "supplier" && role !== "fetcher") {
        return errorJson(400, "bad_role");
      }
      return (await store.setTokenRole(id, role))
        ? json({ ok: true, id, role })
        : errorJson(404, "not_found");
    }
    if (method !== "DELETE") {
      return errorJson(405, "method_not_allowed", { allow: "DELETE, PATCH" });
    }
    return (await store.revokeToken(id, now)) ? json({ ok: true }) : errorJson(404, "not_found");
  }

  if (path === "/api/stats") {
    if (method !== "GET") return errorJson(405, "method_not_allowed", { allow: "GET" });
    return json({
      ...(await store.stats(now)),
      budget: genLimits(c.env).dailyGenBudget,
      haikuUsdCap: genLimits(c.env).dailyHaikuUsdCap,
      transcriptDays: parseIntVar(c.env.TRANSCRIPT_DAYS, 90),
    });
  }

  if (path === "/api/usage") {
    if (method !== "GET") return errorJson(405, "method_not_allowed", { allow: "GET" });
    return json(await store.usage(now, Number(c.url.searchParams.get("days") ?? "14")));
  }

  if (path === "/api/videos") {
    if (method !== "GET") return errorJson(405, "method_not_allowed", { allow: "GET" });
    const param = (name: string): string | null => c.url.searchParams.get(name);
    // A cursor that is not one must not quietly start again from the first page.
    const before = param("before");
    if (before !== null && !/^\d{1,12}\.[A-Za-z0-9_-]{11}$/.test(before)) {
      return errorJson(400, "bad_cursor");
    }
    return json(
      await store.listVideos({
        limit: Number(param("limit") ?? "50"),
        before,
        status: param("status"),
        reason: param("reason"),
        source: param("source"),
        q: param("q"),
      }),
    );
  }

  const videoRoute = /^\/api\/videos\/([^/]+)$/.exec(path);
  if (videoRoute !== null) {
    if (method !== "GET") return errorJson(405, "method_not_allowed", { allow: "GET" });
    const videoId = videoRoute[1];
    if (!isVideoId(videoId)) return errorJson(400, "bad_video_id");
    const found = await store.getVideo(videoId);
    return found === null ? errorJson(404, "not_found") : json(found);
  }

  if (path === "/api/queue") {
    if (method !== "GET") return errorJson(405, "method_not_allowed", { allow: "GET" });
    return json(await store.listQueue(Number(c.url.searchParams.get("limit") ?? "200")));
  }

  if (path === "/api/force") {
    if (method !== "POST") return errorJson(405, "method_not_allowed", { allow: "POST" });
    return force(c);
  }

  if (path === "/api/breaker/close") {
    if (method !== "POST") return errorJson(405, "method_not_allowed", { allow: "POST" });
    const closed = await store.closeBreaker(now);
    if (closed) console.log(JSON.stringify({ evt: "breaker_closed_by_operator" }));
    return json({ closed, breaker: (await store.stats(now)).breaker });
  }

  if (path === "/api/purge") {
    if (method !== "POST") return errorJson(405, "method_not_allowed", { allow: "POST" });
    const body = await readJsonObject(c.request, BODY_LIMIT);
    const videoId = body?.["videoId"];
    if (!isVideoId(videoId)) return errorJson(400, "bad_video_id");
    return json({ purged: await store.purge(videoId) });
  }

  if (path === "/api/preview") {
    if (method !== "POST") return errorJson(405, "method_not_allowed", { allow: "POST" });
    return preview(c);
  }

  return errorJson(404, "not_found");
}

/**
 * Asks for one video again, by id or link. The server reads it now when YouTube lets it;
 * otherwise the video goes to the front of the queue. Nothing here names the video in a log.
 */
async function force(c: Ctx): Promise<Response> {
  const body = await readJsonObject(c.request, BODY_LIMIT);
  const videoId = parseVideoRef(body?.["video"]);
  if (videoId === null) return errorJson(400, "bad_video");

  const now = c.now();
  const started = await getStore(c.env).force(videoId, now, genLimits(c.env));
  if (started.kind === "queued") return json({ videoId, started: "queued", why: started.why });
  if (started.kind === "inflight") return json({ videoId, started: "inflight" });
  if (started.kind === "paused" || started.kind === "full") {
    return json({ videoId, started: started.kind, retryAfter: now + started.retryAfterSec });
  }

  // This request owns the generation: it must end in `finish`, even if we stop waiting.
  const run = settle(c.env, c.deps, videoId, "server", (deps) => runPipeline(videoId, deps), {
    origin: "admin",
  });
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
  return json({
    videoId,
    started: "server",
    result: result ?? { status: "pending", retryAfter: c.now() + PENDING_RETRY_SEC },
  });
}

interface PreviewResult {
  provider: string;
  model: string;
  ms: number;
  outcome: LlmOutcome;
}

/** Runs pipeline steps 1-7 and then the model(s), without touching the store. */
async function preview(c: Ctx): Promise<Response> {
  const body = await readJsonObject(c.request, BODY_LIMIT);
  const videoId = body?.["videoId"];
  if (!isVideoId(videoId)) return errorJson(400, "bad_video_id");
  const rawModels = body?.["models"];
  let models: string[] | null = null;
  if (rawModels !== undefined) {
    if (
      !Array.isArray(rawModels) ||
      rawModels.length > MAX_MODELS ||
      !rawModels.every((m): m is string => typeof m === "string" && MODEL_RE.test(m))
    ) {
      return errorJson(400, "bad_models");
    }
    models = rawModels;
  }

  const deps: PipelineDeps = {
    youtube: c.deps.youtube,
    llm: c.deps.llm,
    providers: [],
    fetchFn: c.fetchFn,
    dearrowApi: c.env.DEARROW_API,
    minViews: parseIntVar(c.env.MIN_VIEWS, 0),
    skipCommunityCheck: body?.["skipCommunityCheck"] === true,
  };
  const prepared = await prepare(videoId, deps);
  const info = prepared.info;
  const out: Record<string, unknown> = {
    video:
      info === undefined
        ? null
        : {
            title: info.title,
            author: info.author,
            lengthSeconds: info.lengthSeconds,
            viewCount: info.viewCount,
          },
    community: prepared.community,
    results: [] as PreviewResult[],
  };

  if (prepared.kind === "stop") {
    out["stopped"] = stopped(prepared);
    return json(out);
  }

  const { transcript, track } = prepared;
  out["transcript"] = {
    chars: transcript.text.length,
    speechChars: transcript.speechChars,
    sampled: transcript.sampled,
    track: track.kind,
    language: track.languageCode,
  };
  const request: TitleRequest = {
    transcript: transcript.text,
    sampled: transcript.sampled,
    language: track.languageCode,
    lengthSeconds: prepared.info.lengthSeconds,
    originalTitle: prepared.info.title,
    channel: prepared.info.author,
    keywords: prepared.info.keywords,
    description: prepared.info.shortDescription,
  };

  const sets: Provider[][] =
    models === null
      ? [c.deps.makeProviders(c.env, c.fetchFn)]
      : models.map((model) =>
          c.deps.makeProviders(
            model.startsWith("claude-")
              ? { ...c.env, LLM_PROVIDERS: "anthropic", ANTHROPIC_MODEL: model }
              : { ...c.env, LLM_PROVIDERS: "workers-ai", WORKERS_AI_MODEL: model },
            c.fetchFn,
          ),
        );
  const results: PreviewResult[] = [];
  for (const providers of sets) {
    const started = Date.now();
    let outcome: LlmOutcome;
    try {
      outcome = await c.deps.llm.generateTitle(request, providers);
    } catch (error) {
      outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) };
    }
    const first = providers[0];
    results.push({
      provider: "provider" in outcome ? outcome.provider : (first?.name ?? "none"),
      model: "model" in outcome ? outcome.model : (first?.model ?? ""),
      ms: Date.now() - started,
      outcome,
    });
  }
  out["results"] = results;
  return json(out);
}

function stopped(prepared: Extract<Prepared, { kind: "stop" }>): {
  reason: string;
  detail: string;
} {
  const outcome = prepared.outcome;
  if (outcome.kind === "none") return { reason: outcome.reason, detail: outcome.detail };
  if (outcome.kind === "error") return { reason: "error", detail: outcome.message };
  return { reason: "blocked", detail: "bot_check" };
}
