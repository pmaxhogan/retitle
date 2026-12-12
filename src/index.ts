import { admin } from "./api/admin.ts";
import { makeCtx, type Ctx, type Deps } from "./api/context.ts";
import { isClientApiPath, preflight, withCors } from "./api/cors.ts";
import { generate, health, lookup, wanted } from "./api/public.ts";
import { clockSeconds } from "./api/context.ts";
import { precomputeRoute } from "./api/precompute.ts";
import { runTick } from "./api/tick.ts";
import type { Env } from "./env.ts";
import { llm, makeProviders } from "./llm/index.ts";
import { errorJson } from "./util/http.ts";
import { youtube } from "./youtube/index.ts";

export { Store } from "./store/store.ts";
export type { Deps } from "./api/context.ts";
export { runTick } from "./api/tick.ts";

const NOT_FOUND = () => errorJson(404, "not_found");
const WRONG_METHOD = (allow: string) => errorJson(405, "method_not_allowed", { allow });

async function route(c: Ctx): Promise<Response> {
  const { pathname } = c.url;
  const method = c.request.method;

  if (pathname === "/healthz") {
    return method === "GET" ? health(c) : WRONG_METHOD("GET");
  }
  if (pathname === "/v1/titles") {
    return method === "POST" ? generate(c) : WRONG_METHOD("POST");
  }
  if (pathname === "/v1/wanted") {
    return method === "GET" ? wanted(c) : WRONG_METHOD("GET");
  }
  const prefix = /^\/v1\/titles\/([^/]+)$/.exec(pathname)?.[1];
  if (prefix !== undefined) {
    return method === "GET" ? lookup(c, prefix) : WRONG_METHOD("GET");
  }
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return admin(c, pathname.slice("/admin".length));
  }
  return (await precomputeRoute(c, pathname)) ?? NOT_FOUND();
}

/** Builds the Worker handler around injected dependencies; tests pass fakes. */
export function createHandler(deps: Deps): ExportedHandler<Env> {
  return {
    async fetch(request, env, exec) {
      // The one place CORS is decided: every answer on the client API passes through it,
      // the 500 below included, so no handler or error path can miss the headers.
      const cors = isClientApiPath(new URL(request.url).pathname);
      if (cors && request.method === "OPTIONS") return preflight();
      let res: Response;
      try {
        res = await route(makeCtx(request, env, exec, deps));
      } catch (error) {
        // Message only: requests, tokens and headers never reach the log.
        console.error(
          JSON.stringify({
            evt: "internal_error",
            message: error instanceof Error ? error.message : "unknown",
          }),
        );
        res = errorJson(500, "internal");
      }
      return cors ? withCors(res) : res;
    },
    async scheduled(_controller, env, exec) {
      exec.waitUntil(
        runTick(env, deps, clockSeconds(deps)).catch((error: unknown) => {
          console.error(
            JSON.stringify({
              evt: "tick_failed",
              message: error instanceof Error ? error.message : "unknown",
            }),
          );
        }),
      );
    },
  };
}

export default createHandler({ youtube, llm, makeProviders });
