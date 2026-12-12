/**
 * Cross-origin access for the client API, so a browser extension can call it from its
 * service worker. Only `/v1/*` and `/healthz` take part: the admin page, the WebSub callback
 * and the /connect pages stay same-origin.
 *
 * `*` is right because a call is authorised by a bearer token in a header, never by a
 * cookie, so `Access-Control-Allow-Credentials` is never sent.
 */

const ALLOW_ORIGIN = "*";
const MAX_AGE_SEC = "86400";

/** True for the routes that answer cross-origin. */
export function isClientApiPath(pathname: string): boolean {
  return pathname === "/healthz" || pathname === "/v1" || pathname.startsWith("/v1/");
}

/** The answer to a preflight. It needs no token and never reaches the Store. */
export function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": ALLOW_ORIGIN,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-max-age": MAX_AGE_SEC,
    },
  });
}

/**
 * The response with the CORS headers added. `Retry-After` is exposed because a browser hides
 * it from a cross-origin caller otherwise, and the client rules depend on it. The response is
 * copied so one with immutable headers (a passed-through fetch) cannot make this throw.
 */
export function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("access-control-allow-origin", ALLOW_ORIGIN);
  out.headers.set("access-control-expose-headers", "Retry-After");
  return out;
}
