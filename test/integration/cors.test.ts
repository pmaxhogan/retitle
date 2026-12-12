import { reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { call, get, harness, newToken, send } from "./helpers.ts";

const ID = "dQw4w9WgXcQ";
const OTHER = "9bZkp7q19f0";
const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

beforeEach(async () => {
  await reset();
});
afterEach(() => vi.restoreAllMocks());

/** A Store binding that fails the test if anything reaches for it. */
const NO_STORE = {
  STORE: new Proxy(
    {},
    {
      get() {
        throw new Error("the Store must not be touched");
      },
    },
  ),
} as unknown as Record<string, string>;

function expectCors(res: Response): void {
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(res.headers.get("access-control-expose-headers")).toBe("Retry-After");
  expect(res.headers.has("access-control-allow-credentials")).toBe(false);
}

function expectNoCors(res: Response): void {
  for (const [name] of res.headers) expect(name).not.toMatch(/^access-control-/);
}

const preflightRequest = (path: string, method = "POST"): Request =>
  new Request(`https://retitle.test${path}`, {
    method: "OPTIONS",
    headers: {
      origin: ORIGIN,
      "access-control-request-method": method,
      "access-control-request-headers": "authorization,content-type",
    },
  });

describe("preflight", () => {
  it.each([
    ["/v1/titles", "POST"],
    ["/v1/titles/5f3a", "GET"],
    ["/v1/wanted", "GET"],
    ["/healthz", "GET"],
  ])(
    "answers OPTIONS %s with 204 and the allow headers, no token, no Store",
    async (path, method) => {
      const h = harness();
      const { res } = await call(h.deps, preflightRequest(path, method), NO_STORE);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(res.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type");
      expect(res.headers.get("access-control-max-age")).toBe("86400");
      expect(res.headers.has("access-control-allow-credentials")).toBe(false);
    },
  );

  it("is not counted against any limit, and works with every limit at zero", async () => {
    const h = harness();
    const zero = {
      ...NO_STORE,
      READS_PER_TOKEN_PER_MIN: "0",
      GEN_PER_TOKEN_PER_MIN: "0",
      DAILY_GEN_BUDGET: "0",
    };
    for (let i = 0; i < 3; i++) {
      expect((await call(h.deps, preflightRequest("/v1/titles"), zero)).res.status).toBe(204);
    }
  });

  it("answers a plain OPTIONS without request headers too", async () => {
    const h = harness();
    const { res } = await call(h.deps, send("OPTIONS", "/v1/titles/5f3a"), NO_STORE);
    expect(res.status).toBe(204);
  });
});

describe("responses on the client API", () => {
  it("carry the headers on a 200 lookup and keep their own", async () => {
    const h = harness();
    const t = await newToken();
    const { res } = await call(h.deps, get("/v1/titles/5f3a", t.token, { origin: ORIGIN }));
    expect(res.status).toBe(200);
    expectCors(res);
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({ v: 1 });
  });

  it("carry them on /healthz", async () => {
    const h = harness();
    const { res } = await call(h.deps, get("/healthz"));
    expect(res.status).toBe(200);
    expectCors(res);
  });

  it("carry them on a 401", async () => {
    const h = harness();
    const { res } = await call(h.deps, get("/v1/titles/5f3a"), { PUBLIC_MODE: "false" });
    expect(res.status).toBe(401);
    expectCors(res);
  });

  it("carry them on a 429, with Retry-After still there", async () => {
    const h = harness();
    const t = await newToken();
    const limit = { GEN_PER_TOKEN_PER_MIN: "1" };
    await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token), limit);
    const { res } = await call(
      h.deps,
      send("POST", "/v1/titles", { videoId: OTHER }, t.token),
      limit,
    );
    expect(res.status).toBe(429);
    expectCors(res);
    expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("carry them on a 503 paused, with Retry-After", async () => {
    const h = harness();
    const t = await newToken();
    const { res } = await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token), {
      DAILY_GEN_BUDGET: "0",
    });
    expect(res.status).toBe(503);
    expectCors(res);
    expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
  });

  it("carry them on 400, 403, 404 and 405 answers", async () => {
    const h = harness();
    const t = await newToken("reader", "reader");
    const cases: [Request, number][] = [
      [get("/v1/titles/zz", t.token), 400],
      [send("POST", "/v1/titles", { videoId: "short" }, t.token), 400],
      [get("/v1/wanted", t.token), 403],
      [get("/v1/nothing-here", t.token), 404],
      [send("DELETE", "/v1/titles", undefined, t.token), 405],
      [send("POST", "/healthz"), 405],
    ];
    for (const [request, status] of cases) {
      const { res } = await call(h.deps, request);
      expect(res.status, `${request.method} ${request.url}`).toBe(status);
      expectCors(res);
    }
  });

  it("carry them on a 500 from an unexpected exception", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = harness({
      llm: new Proxy({} as never, {
        get() {
          throw new Error("kaboom");
        },
      }),
    });
    const { res } = await call(h.deps, get("/healthz"));
    expect(res.status).toBe(500);
    expectCors(res);
  });
});

describe("everything else stays same-origin", () => {
  it("adds nothing to the admin page or its API", async () => {
    const h = harness();
    for (const request of [
      get("/admin"),
      get("/admin/api/stats", "test-admin-token", { origin: ORIGIN }),
      get("/admin/api/stats", undefined, { origin: ORIGIN }),
    ]) {
      const { res } = await call(h.deps, request);
      expectNoCors(res);
    }
  });

  it("does not answer a preflight on /admin", async () => {
    const h = harness();
    for (const path of ["/admin", "/admin/api/stats"]) {
      const { res } = await call(h.deps, preflightRequest(path));
      expect(res.status).not.toBe(204);
      expectNoCors(res);
    }
  });

  it("adds nothing to unknown paths or the precompute and callback routes", async () => {
    const h = harness();
    for (const path of [
      "/",
      "/nope",
      "/healthz/extra",
      "/v10",
      "/websub/x",
      "/connect",
      "/privacy",
    ]) {
      for (const request of [get(path), preflightRequest(path)]) {
        const { res } = await call(h.deps, request);
        expectNoCors(res);
        expect(res.status, `${request.method} ${path}`).not.toBe(204);
      }
    }
  });
});
