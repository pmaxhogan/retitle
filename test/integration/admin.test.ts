import { reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { clearAccessCache, type Jwk } from "../../src/api/access.ts";
import type { Provider } from "../../src/types.ts";
import { base64Url } from "../../src/util/hash.ts";
import { fakeLlm, fakeYouTube, PROVIDER, TRACK, videoInfo } from "../unit/core/fakes.ts";
import { call, get, harness, newToken, NOW, send, store } from "./helpers.ts";

const ID = "dQw4w9WgXcQ";
const ADMIN = "test-admin-token";
const TEAM = "acme.cloudflareaccess.com";
const AUD = "app-aud-tag";

beforeEach(async () => {
  await reset();
  clearAccessCache();
});

// Responses are inspected loosely: each test asserts the shape it cares about.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

async function body(res: Response): Promise<Record<string, Loose>> {
  return (await res.json()) as Record<string, Loose>;
}

const asAdmin = (method: string, path: string, payload?: unknown) =>
  send(method, `/admin${path}`, payload, ADMIN);

describe("availability", () => {
  const off = { ADMIN_TOKEN: "", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" };

  it("is a 404 everywhere when no way to authenticate is configured", async () => {
    const h = harness();
    for (const path of ["/admin", "/admin/", "/admin/api/stats", "/admin/api/tokens"]) {
      const { res } = await call(h.deps, get(path, ADMIN), off);
      expect(res.status, path).toBe(404);
      expect(await body(res)).toEqual({ error: "not_found" });
    }
  });

  it("is enabled by the bearer secret alone or by Access alone", async () => {
    const h = harness();
    expect((await call(h.deps, get("/admin"), { ...off, ADMIN_TOKEN: ADMIN })).res.status).toBe(
      200,
    );
    expect(
      (await call(h.deps, get("/admin"), { ...off, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD })).res
        .status,
    ).toBe(200);
    expect(
      (await call(h.deps, get("/admin"), { ...off, ACCESS_TEAM_DOMAIN: TEAM })).res.status,
    ).toBe(404);
  });
});

describe("the page", () => {
  it("is one self-contained HTML document with a strict policy", async () => {
    const h = harness();
    const { res } = await call(h.deps, get("/admin"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    // A proxy in front may not add a script of its own to the page.
    expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
    const html = await res.text();
    const nonce = /nonce-([0-9a-f-]+)/.exec(csp)?.[1] ?? "missing";
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).not.toMatch(/(?:src|href)="https?:/);
    expect(html).not.toMatch(/[\u0080-\uffff]/);
    for (const route of ["/admin/api/tokens", "/admin/api/stats", "/admin/api/purge"]) {
      expect(html).toContain(route);
    }
  });

  it("uses a fresh nonce each time and refuses other methods", async () => {
    const h = harness();
    const a = (await call(h.deps, get("/admin"))).res.headers.get("content-security-policy");
    const b = (await call(h.deps, get("/admin"))).res.headers.get("content-security-policy");
    expect(a).not.toBe(b);
    const { res } = await call(h.deps, send("POST", "/admin", {}));
    expect(res.status).toBe(405);
  });
});

describe("authentication", () => {
  it("rejects missing and wrong bearer tokens", async () => {
    const h = harness();
    for (const request of [
      get("/admin/api/stats"),
      get("/admin/api/stats", "wrong"),
      get("/admin/api/stats", `${ADMIN}x`),
      get("/admin/api/stats", ""),
    ]) {
      const { res } = await call(h.deps, request);
      expect(res.status).toBe(401);
      expect(await body(res)).toEqual({ error: "unauthorized" });
    }
  });

  it("does not accept a client token as an admin credential", async () => {
    const h = harness();
    const t = await newToken();
    expect((await call(h.deps, get("/admin/api/stats", t.token))).res.status).toBe(401);
  });

  it("accepts the admin bearer secret", async () => {
    const h = harness();
    expect((await call(h.deps, get("/admin/api/stats", ADMIN))).res.status).toBe(200);
  });

  it("answers 401 before 404 for unknown API paths", async () => {
    const h = harness();
    expect((await call(h.deps, get("/admin/api/nope"))).res.status).toBe(401);
    expect((await call(h.deps, get("/admin/api/nope", ADMIN))).res.status).toBe(404);
  });
});

describe("Cloudflare Access", () => {
  const env = { ADMIN_TOKEN: "", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
  const enc = new TextEncoder();
  const part = (v: unknown) => base64Url(enc.encode(JSON.stringify(v)));

  async function keyPair(kid: string) {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    return { privateKey: pair.privateKey, jwk: { kty: "RSA", kid, n: jwk.n, e: jwk.e } as Jwk };
  }

  async function mint(
    pair: Awaited<ReturnType<typeof keyPair>>,
    claims: Record<string, unknown> = {},
  ) {
    const head = part({ alg: "RS256", kid: pair.jwk.kid });
    const payload = part({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW + 600, ...claims });
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      enc.encode(`${head}.${payload}`),
    );
    return `${head}.${payload}.${base64Url(new Uint8Array(sig))}`;
  }

  it("lets a valid assertion in and keeps invalid ones out", async () => {
    const pair = await keyPair("k1");
    const stranger = await keyPair("k1");
    const h = harness({ jwks: () => Promise.resolve([pair.jwk]) });
    const withJwt = (token: string) =>
      get("/admin/api/stats", undefined, { "cf-access-jwt-assertion": token });

    expect((await call(h.deps, withJwt(await mint(pair)), env)).res.status).toBe(200);
    expect((await call(h.deps, withJwt(await mint(stranger)), env)).res.status).toBe(401);
    expect(
      (await call(h.deps, withJwt(await mint(pair, { aud: ["other"] })), env)).res.status,
    ).toBe(401);
    expect(
      (await call(h.deps, withJwt(await mint(pair, { exp: NOW - 100 })), env)).res.status,
    ).toBe(401);
    expect((await call(h.deps, get("/admin/api/stats"), env)).res.status).toBe(401);
  });

  it("works next to the bearer secret, either one is enough", async () => {
    const pair = await keyPair("k1");
    const h = harness({ jwks: () => Promise.resolve([pair.jwk]) });
    const both = { ...env, ADMIN_TOKEN: ADMIN };
    expect((await call(h.deps, get("/admin/api/stats", ADMIN), both)).res.status).toBe(200);
    const jwt = await mint(pair);
    expect(
      (
        await call(
          h.deps,
          get("/admin/api/stats", "wrong", { "cf-access-jwt-assertion": jwt }),
          both,
        )
      ).res.status,
    ).toBe(200);
  });

  it("is not used when the application is not configured, whatever header is sent", async () => {
    const pair = await keyPair("k1");
    const h = harness({ jwks: () => Promise.resolve([pair.jwk]) });
    const { res } = await call(
      h.deps,
      get("/admin/api/stats", undefined, { "cf-access-jwt-assertion": await mint(pair) }),
      {
        ADMIN_TOKEN: ADMIN,
        ACCESS_TEAM_DOMAIN: "",
        ACCESS_AUD: "",
      },
    );
    expect(res.status).toBe(401);
  });
});

describe("tokens", () => {
  it("creates, lists, uses and revokes a token", async () => {
    const h = harness();
    const created = await call(h.deps, asAdmin("POST", "/api/tokens", { label: "  my phone  " }));
    expect(created.res.status).toBe(201);
    const made = await body(created.res);
    expect(made).toMatchObject({ label: "my phone" });
    expect(made["token"]).toMatch(/^rt_/);

    const listed = await body((await call(h.deps, asAdmin("GET", "/api/tokens"))).res);
    expect(listed["tokens"]).toEqual([
      { id: made["id"], label: "my phone", role: "reader", createdAt: NOW, revokedAt: null },
    ]);
    expect(JSON.stringify(listed)).not.toContain(made["token"]);

    expect((await call(h.deps, get("/v1/titles/abcd", made["token"]))).res.status).toBe(200);

    const revoked = await call(h.deps, asAdmin("DELETE", `/api/tokens/${made["id"]}`));
    expect(revoked.res.status).toBe(200);
    expect(await body(revoked.res)).toEqual({ ok: true });
    expect((await call(h.deps, get("/v1/titles/abcd", made["token"]))).res.status).toBe(401);
    const after = await body((await call(h.deps, asAdmin("GET", "/api/tokens"))).res);
    expect(after["tokens"][0].revokedAt).toBe(NOW);
  });

  it("validates the label", async () => {
    const h = harness();
    for (const payload of [
      {},
      { label: "" },
      { label: "   " },
      { label: 5 },
      { label: "x".repeat(81) },
      "nope",
    ]) {
      const { res } = await call(h.deps, asAdmin("POST", "/api/tokens", payload));
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(await body(res)).toEqual({ error: "bad_label" });
    }
    expect(await store().listTokens()).toEqual([]);
  });

  it("404s an unknown or malformed token id and refuses other methods", async () => {
    const h = harness();
    expect((await call(h.deps, asAdmin("DELETE", "/api/tokens/tk_unknown"))).res.status).toBe(404);
    expect((await call(h.deps, asAdmin("DELETE", "/api/tokens/a b"))).res.status).toBe(404);
    const get405 = await call(h.deps, asAdmin("GET", "/api/tokens/tk_x"));
    expect(get405.res.status).toBe(405);
    expect(get405.res.headers.get("allow")).toBe("DELETE, PATCH");
    expect((await call(h.deps, asAdmin("PUT", "/api/tokens"))).res.status).toBe(405);
  });
});

describe("stats and purge", () => {
  it("reports the store's numbers", async () => {
    const h = harness();
    const t = await newToken();
    await (await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token))).settled();
    const stats = await body((await call(h.deps, asAdmin("GET", "/api/stats"))).res);
    expect(stats).toMatchObject({
      titles: { ok: 1, none: {}, pending: 0 },
      tokens: { active: 1, revoked: 0 },
      breaker: { open: false },
      today: { generations: 1 },
    });
    expect((await call(h.deps, asAdmin("POST", "/api/stats"))).res.status).toBe(405);
  });

  it("purges a stored video so the next request regenerates it", async () => {
    const h = harness();
    const t = await newToken();
    await (await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token))).settled();
    const purged = await call(h.deps, asAdmin("POST", "/api/purge", { videoId: ID }));
    expect(await body(purged.res)).toEqual({ purged: true });
    expect(
      await body((await call(h.deps, asAdmin("POST", "/api/purge", { videoId: ID }))).res),
    ).toEqual({ purged: false });
    await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    expect(h.llm.requests).toHaveLength(2);
  });

  it("validates the purge request", async () => {
    const h = harness();
    expect((await call(h.deps, asAdmin("POST", "/api/purge", { videoId: "bad" }))).res.status).toBe(
      400,
    );
    expect((await call(h.deps, asAdmin("POST", "/api/purge", "nope"))).res.status).toBe(400);
    expect((await call(h.deps, asAdmin("GET", "/api/purge"))).res.status).toBe(405);
  });
});

describe("preview", () => {
  const preview = (h: ReturnType<typeof harness>, payload: unknown) =>
    call(h.deps, asAdmin("POST", "/api/preview", payload));

  it("runs steps 1-7 and the configured providers once, without writing anything", async () => {
    const h = harness();
    const { res } = await preview(h, { videoId: ID });
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out).toMatchObject({
      video: { title: "Original Title", author: "A Channel", lengthSeconds: 600, viewCount: 1000 },
      community: "no",
      transcript: { speechChars: 480, sampled: false, track: "asr", language: "en" },
    });
    expect(out["transcript"].chars).toBeGreaterThan(0);
    expect(out["stopped"]).toBeUndefined();
    expect(out["results"]).toHaveLength(1);
    expect(out["results"][0]).toMatchObject({
      provider: "workers-ai",
      model: "m1",
      outcome: { kind: "ok", title: "A Fine Title" },
    });
    expect(typeof out["results"][0].ms).toBe("number");
    expect(h.llm.requests).toHaveLength(1);
    expect(h.llm.requests[0]?.req.originalTitle).toBe("Original Title");

    const stats = await store().stats(NOW);
    expect(stats.titles).toMatchObject({ ok: 0, none: {}, pending: 0 });
    expect(stats.today.generations).toBe(0);
  });

  it("tries each requested Workers AI model with its own provider", async () => {
    const seen: { llm: string; model: string }[] = [];
    const llm = fakeLlm();
    llm.generateTitle = (_req, providers) =>
      Promise.resolve({
        kind: "ok",
        title: `from ${providers[0]?.model}`,
        provider: "workers-ai",
        model: providers[0]?.model ?? "?",
        attempts: 1,
      });
    const h = harness({
      llm,
      makeProviders: (cfg): Provider[] => {
        seen.push({ llm: cfg.LLM_PROVIDERS, model: cfg.WORKERS_AI_MODEL });
        return [{ ...PROVIDER, model: cfg.WORKERS_AI_MODEL }];
      },
    });
    const models = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/zai-org/glm-4.7-flash"];
    const out = await body((await preview(h, { videoId: ID, models })).res);
    expect(seen).toEqual(models.map((model) => ({ llm: "workers-ai", model })));
    expect(
      out["results"].map((r: { model: string; outcome: { title: string } }) => [
        r.model,
        r.outcome.title,
      ]),
    ).toEqual(models.map((m) => [m, `from ${m}`]));
  });

  it("routes a Claude model id to the Anthropic provider", async () => {
    const seen: { llm: string; anthropic: string }[] = [];
    const h = harness({
      makeProviders: (cfg): Provider[] => {
        seen.push({ llm: cfg.LLM_PROVIDERS, anthropic: cfg.ANTHROPIC_MODEL });
        return [{ ...PROVIDER, name: "anthropic", model: cfg.ANTHROPIC_MODEL }];
      },
    });
    const { res } = await preview(h, { videoId: ID, models: ["claude-haiku-5-5"] });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ llm: "anthropic", anthropic: "claude-haiku-5-5" }]);
  });

  it("names the provider from its outcome, or from the first provider on failure", async () => {
    const h = harness({
      llm: fakeLlm({ kind: "declined", reason: "music", provider: "anthropic", model: "claude-x" }),
    });
    const declined = await body((await preview(h, { videoId: ID })).res);
    expect(declined["results"][0]).toMatchObject({ provider: "anthropic", model: "claude-x" });

    const failing = harness({ llm: fakeLlm({ kind: "error", message: "all failed" }) });
    const failed = await body((await preview(failing, { videoId: ID })).res);
    expect(failed["results"][0]).toMatchObject({
      provider: "workers-ai",
      model: "m1",
      outcome: { kind: "error" },
    });

    const empty = harness({
      makeProviders: () => [],
      llm: fakeLlm({ kind: "error", message: "none" }),
    });
    expect((await body((await preview(empty, { videoId: ID })).res))["results"][0]).toMatchObject({
      provider: "none",
      model: "",
    });
  });

  it("records a model that throws as an error result", async () => {
    const h = harness();
    h.llm.generateTitle = () => Promise.reject(new Error("model down"));
    const out = await body((await preview(h, { videoId: ID })).res);
    expect(out["results"][0].outcome).toEqual({ kind: "error", message: "model down" });
    h.llm.generateTitle = () => Promise.reject("odd");
    expect((await body((await preview(h, { videoId: ID })).res))["results"][0].outcome).toEqual({
      kind: "error",
      message: "odd",
    });
  });

  it("stops where the pipeline would and says why", async () => {
    const stop = async (youtube: ReturnType<typeof fakeYouTube>) => {
      const h = harness({ youtube });
      const out = await body((await preview(h, { videoId: ID })).res);
      expect(h.llm.requests).toHaveLength(0);
      expect(out["results"]).toEqual([]);
      expect(out["transcript"]).toBeUndefined();
      return out;
    };
    expect((await stop(fakeYouTube({ track: null })))["stopped"]).toEqual({
      reason: "no_transcript",
      detail: "no_track",
    });
    expect(
      (
        await stop(
          fakeYouTube({ eligibility: { eligible: false, reason: "live", retryAfterSec: 60 } }),
        )
      )["stopped"],
    ).toEqual({ reason: "ineligible", detail: "live" });
    expect(
      (await stop(fakeYouTube({ player: { kind: "error", message: "http 500" } })))["stopped"],
    ).toEqual({
      reason: "error",
      detail: "http 500",
    });
    const blocked = await stop(fakeYouTube({ player: { kind: "bot_check" } }));
    expect(blocked["stopped"]).toEqual({ reason: "blocked", detail: "bot_check" });
    expect(blocked["video"]).toBeNull();
    expect(
      (await stop(fakeYouTube({ text: { text: "um", speechChars: 5, sampled: false } })))[
        "stopped"
      ],
    ).toEqual({
      reason: "declined",
      detail: "thin_transcript",
    });
  });

  it("still shows the video and can skip the community check", async () => {
    const community = {
      fetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify({ [ID]: { titles: [{ title: "t", votes: 4 }] } })),
        ),
    };
    const stopped = await body((await preview(harness(community), { videoId: ID })).res);
    expect(stopped).toMatchObject({
      community: "yes",
      video: { title: "Original Title" },
      stopped: { reason: "community" },
    });

    const skipped = await body(
      (await preview(harness(community), { videoId: ID, skipCommunityCheck: true })).res,
    );
    expect(skipped["community"]).toBe("skipped");
    expect(skipped["stopped"]).toBeUndefined();
    expect(skipped["results"]).toHaveLength(1);
  });

  it("reports an unreachable DeArrow as unknown and stops", async () => {
    const h = harness({ fetchFn: () => Promise.reject(new Error("offline")) });
    const out = await body((await preview(h, { videoId: ID })).res);
    expect(out["community"]).toBe("unknown");
    expect(out["stopped"]).toEqual({ reason: "failed", detail: "dearrow_unreachable" });
  });

  it("validates its input", async () => {
    const h = harness();
    expect((await preview(h, { videoId: "bad" })).res.status).toBe(400);
    expect((await preview(h, "nope")).res.status).toBe(400);
    for (const models of [
      "x",
      [5],
      ["not-a-model"],
      ["@cf/ok", "evil/../x y"],
      Array(9).fill("@cf/a/b"),
    ]) {
      const { res } = await preview(h, { videoId: ID, models });
      expect(res.status, JSON.stringify(models)).toBe(400);
      expect(await body(res)).toEqual({ error: "bad_models" });
    }
    expect((await call(h.deps, asAdmin("GET", "/api/preview"))).res.status).toBe(405);
    expect(h.youtube.calls).toEqual([]);
  });

  it("uses the pipeline's own eligibility and track steps", async () => {
    const youtube = fakeYouTube({
      player: { kind: "ok", info: videoInfo({ captionTracks: [TRACK] }), client: "web" },
    });
    const h = harness({ youtube });
    await preview(h, { videoId: ID });
    expect(youtube.calls).toEqual(["player", "eligibility", "track", "transcript", "text"]);
  });
});

describe("token roles", () => {
  it("creates a token with the asked role, reader by default, and lists it", async () => {
    const h = harness();
    const made = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "home", role: "fetcher" }))).res,
    );
    expect(made).toMatchObject({ label: "home", role: "fetcher" });
    const plain = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "phone" }))).res,
    );
    expect(plain["role"]).toBe("reader");
    const reader = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "tv", role: "reader" }))).res,
    );
    expect(reader["role"]).toBe("reader");
    const supplier = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "me", role: "supplier" }))).res,
    );
    expect(supplier["role"]).toBe("supplier");

    const listed = await body((await call(h.deps, asAdmin("GET", "/api/tokens"))).res);
    expect(listed["tokens"].map((t: { role: string }) => t.role).sort()).toEqual([
      "fetcher",
      "reader",
      "reader",
      "supplier",
    ]);
  });

  it("refuses an unknown role", async () => {
    const h = harness();
    for (const role of ["admin", 5, null, ""]) {
      const { res } = await call(h.deps, asAdmin("POST", "/api/tokens", { label: "x", role }));
      expect(res.status, String(role)).toBe(400);
      expect(await body(res)).toEqual({ error: "bad_role" });
    }
    expect(await store().listTokens()).toEqual([]);
  });

  it("applies the role: a reader token cannot supply, a fetcher token can lease", async () => {
    const h = harness();
    const reader = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "r", role: "reader" }))).res,
    );
    const fetcher = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "f", role: "fetcher" }))).res,
    );
    expect((await call(h.deps, get("/v1/wanted", reader["token"]))).res.status).toBe(403);
    expect((await call(h.deps, get("/v1/wanted", fetcher["token"]))).res.status).toBe(200);
  });

  it("offers the roles on the page, reader preselected, and a control per token", async () => {
    const h = harness();
    const html = await (await call(h.deps, get("/admin"))).res.text();
    // The page builds its controls in script. The first option of a select is the one chosen,
    // so the order of this list is what makes a new token a reader.
    expect(html).toContain(
      '["reader", "supplier", "fetcher"].map((x) => h("option", { value: x }, x))',
    );
    expect(html).toContain('"PATCH"');
  });

  it("shows a cost estimate that names the day its prices were read", async () => {
    const h = harness();
    const html = await (await call(h.deps, get("/admin"))).res.text();
    expect(html).toMatch(/<main data-prices="\d{4}-\d{2}-\d{2}">/);
    expect(html).toContain('{ label: "Cost", num: true, title: COST_NOTE }');
    expect(html).toContain("usd(run.costUsd)");
  });

  it("builds the token box only when a token is asked for", async () => {
    const h = harness();
    const html = await (await call(h.deps, get("/admin"))).res.text();
    // A password field in the page from the start makes a password manager fill the saved
    // user name into the nearest text field, which is the Videos search box.
    expect(html).not.toMatch(/<input[^>]*type="password"/);
    expect(html).toContain('<form id="auth" class="msg" hidden autocomplete="off"></form>');
    expect(html).toContain("askToken();");
  });

  it("changes an existing token's role, and the new role applies at once", async () => {
    const h = harness();
    const made = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "phone" }))).res,
    );
    expect((await call(h.deps, get("/v1/wanted", made["token"]))).res.status).toBe(403);

    const patched = await call(
      h.deps,
      asAdmin("PATCH", `/api/tokens/${made["id"]}`, { role: "fetcher" }),
    );
    expect(patched.res.status).toBe(200);
    expect(await body(patched.res)).toEqual({ ok: true, id: made["id"], role: "fetcher" });
    expect((await call(h.deps, get("/v1/wanted", made["token"]))).res.status).toBe(200);
    expect((await store().listTokens())[0]?.role).toBe("fetcher");

    await call(h.deps, asAdmin("PATCH", `/api/tokens/${made["id"]}`, { role: "reader" }));
    expect((await call(h.deps, get("/v1/wanted", made["token"]))).res.status).toBe(403);
  });

  it("refuses a bad role or an unknown token on a role change, and needs the admin", async () => {
    const h = harness();
    const made = await body(
      (await call(h.deps, asAdmin("POST", "/api/tokens", { label: "phone" }))).res,
    );
    for (const role of ["admin", 5, null, undefined]) {
      const { res } = await call(
        h.deps,
        asAdmin("PATCH", `/api/tokens/${made["id"]}`, role === undefined ? {} : { role }),
      );
      expect(res.status, String(role)).toBe(400);
      expect(await body(res)).toEqual({ error: "bad_role" });
    }
    const missing = await call(
      h.deps,
      asAdmin("PATCH", "/api/tokens/tk_unknown", { role: "reader" }),
    );
    expect(missing.res.status).toBe(404);
    expect((await store().listTokens())[0]?.role).toBe("reader");
    const anon = await call(
      h.deps,
      new Request(`https://retitle.test/admin/api/tokens/${made["id"]}`, {
        method: "PATCH",
        body: JSON.stringify({ role: "fetcher" }),
      }),
    );
    expect(anon.res.status).toBe(401);
  });
});

describe("queue and sources in stats and purge", () => {
  it("shows the wanted queue and titles by source", async () => {
    const h = harness({ youtube: fakeYouTube({ player: { kind: "bot_check" } }) });
    const t = await newToken();
    await call(h.deps, send("POST", "/v1/titles", { videoId: ID }, t.token));
    await store().enqueueWanted(["f0000000001"], "feed", 0, NOW);
    const stats = await body((await call(h.deps, asAdmin("GET", "/api/stats"))).res);
    expect(stats["wanted"]).toEqual({ admin: 0, ondemand: 1, push: 0, feed: 1, leased: 0 });
    expect(stats["titles"]["source"]).toEqual({ server: 0, supplied: 0 });
  });

  it("purges a video from the queue too", async () => {
    const h = harness();
    await store().enqueueWanted([ID], "feed", 0, NOW);
    expect(
      await body((await call(h.deps, asAdmin("POST", "/api/purge", { videoId: ID }))).res),
    ).toEqual({
      purged: true,
    });
    expect((await store().stats(NOW)).wanted.feed).toBe(0);
  });
});
