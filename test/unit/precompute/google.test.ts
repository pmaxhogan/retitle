import { createHmac } from "node:crypto";

import { describe, it, expect } from "vitest";

import {
  GOOGLE_SCOPE,
  authUrl,
  exchangeCode,
  listSubscriptions,
  refreshAccessToken,
  revokeToken,
  signState,
  verifyState,
} from "../../../src/precompute/google.ts";

interface Call {
  input: string;
  init?: RequestInit;
}

function fake(responses: Array<Response | Error>): {
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchFn = (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({ input, init });
    const next = responses.shift() ?? new Response("{}", { status: 500 });
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  return { fetchFn, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const id = (n: number): string => `UC${String(n).padStart(22, "0")}`;
const page = (ids: string[], next?: string): Response =>
  json({
    items: ids.map((c) => ({ snippet: { resourceId: { kind: "youtube#channel", channelId: c } } })),
    ...(next ? { nextPageToken: next } : {}),
  });

describe("authUrl", () => {
  const base = { clientId: "cid", redirectUri: "https://example.test/cb", state: "st" };

  it("builds an online request by default", () => {
    const url = new URL(authUrl(base));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "cid",
      redirect_uri: "https://example.test/cb",
      response_type: "code",
      scope: GOOGLE_SCOPE,
      state: "st",
      include_granted_scopes: "false",
      access_type: "online",
    });
  });

  it("asks for a refresh token when offline", () => {
    const params = new URL(authUrl({ ...base, offline: true })).searchParams;
    expect(params.get("access_type")).toBe("offline");
    expect(params.get("prompt")).toBe("consent");
  });
});

describe("exchangeCode", () => {
  const args = {
    clientId: "cid",
    clientSecret: "sec",
    redirectUri: "https://x.test/cb",
    code: "c0de",
  };

  it("posts a form and returns tokens", async () => {
    const { fetchFn, calls } = fake([json({ access_token: "at", refresh_token: "rt" })]);
    expect(await exchangeCode(fetchFn, args)).toEqual({
      ok: true,
      accessToken: "at",
      refreshToken: "rt",
    });
    expect(calls[0]?.input).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.init?.body as string))).toEqual({
      grant_type: "authorization_code",
      code: "c0de",
      client_id: "cid",
      client_secret: "sec",
      redirect_uri: "https://x.test/cb",
    });
  });

  it("returns a null refresh token when absent", async () => {
    const { fetchFn } = fake([json({ access_token: "at" })]);
    expect(await exchangeCode(fetchFn, args)).toEqual({
      ok: true,
      accessToken: "at",
      refreshToken: null,
    });
  });

  it("maps an OAuth error code, never echoing the body", async () => {
    const { fetchFn } = fake([
      json({ error: "invalid_grant", error_description: "secret detail" }, 400),
    ]);
    expect(await exchangeCode(fetchFn, args)).toEqual({ ok: false, error: "invalid_grant" });
  });

  it("falls back to the http status for unusable errors", async () => {
    for (const body of [
      json({ error: "Not A Code!!" }, 502),
      new Response("<html>", { status: 502 }),
    ]) {
      const { fetchFn } = fake([body]);
      expect(await exchangeCode(fetchFn, args)).toEqual({ ok: false, error: "http_502" });
    }
  });

  it("reports bad responses and network errors", async () => {
    expect(await exchangeCode(fake([json({})]).fetchFn, args)).toEqual({
      ok: false,
      error: "bad_response",
    });
    expect(await exchangeCode(fake([new Response("nope")]).fetchFn, args)).toEqual({
      ok: false,
      error: "bad_response",
    });
    expect(await exchangeCode(fake([new Error("down")]).fetchFn, args)).toEqual({
      ok: false,
      error: "network_error",
    });
  });
});

describe("listSubscriptions", () => {
  it("follows pages, validates and dedupes", async () => {
    const { fetchFn, calls } = fake([page([id(1), id(2), "bogus"], "tok2"), page([id(2), id(3)])]);
    const out = await listSubscriptions(fetchFn, "at");
    expect(out).toEqual({ ok: true, channelIds: [id(1), id(2), id(3)], truncated: false });
    expect(calls).toHaveLength(2);
    const first = new URL(calls[0]?.input ?? "");
    expect(first.origin + first.pathname).toBe(
      "https://www.googleapis.com/youtube/v3/subscriptions",
    );
    expect(Object.fromEntries(first.searchParams)).toEqual({
      part: "snippet",
      mine: "true",
      maxResults: "50",
    });
    expect(new URL(calls[1]?.input ?? "").searchParams.get("pageToken")).toBe("tok2");
    expect((calls[0]?.init?.headers as Record<string, string>)["authorization"]).toBe("Bearer at");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("truncates at maxChannels", async () => {
    const { fetchFn, calls } = fake([page([id(1), id(2), id(3)], "more"), page([id(4)])]);
    expect(await listSubscriptions(fetchFn, "at", 2)).toEqual({
      ok: true,
      channelIds: [id(1), id(2)],
      truncated: true,
    });
    expect(calls).toHaveLength(1);
  });

  it("is not truncated when the limit is exactly met", async () => {
    const { fetchFn } = fake([page([id(1), id(2)])]);
    expect(await listSubscriptions(fetchFn, "at", 2)).toEqual({
      ok: true,
      channelIds: [id(1), id(2)],
      truncated: false,
    });
  });

  it("does not count a repeated id as exceeding the limit", async () => {
    const { fetchFn } = fake([page([id(1), id(2), id(1)])]);
    expect((await listSubscriptions(fetchFn, "at", 2)).ok).toBe(true);
  });

  it("stops after 200 pages", async () => {
    let n = 0;
    const calls: string[] = [];
    const fetchFn = (input: string): Promise<Response> => {
      calls.push(input);
      n++;
      return Promise.resolve(page([id(n)], `t${n}`));
    };
    const out = await listSubscriptions(fetchFn, "at");
    expect(calls).toHaveLength(200);
    expect(out.ok && out.channelIds.length).toBe(200);
  });

  it("handles empty and odd pages", async () => {
    expect(await listSubscriptions(fake([json({})]).fetchFn, "at")).toEqual({
      ok: true,
      channelIds: [],
      truncated: false,
    });
    const odd = json({
      items: [null, {}, { snippet: {} }, { snippet: { resourceId: { channelId: 5 } } }],
    });
    expect(await listSubscriptions(fake([odd]).fetchFn, "at")).toEqual({
      ok: true,
      channelIds: [],
      truncated: false,
    });
  });

  it("maps errors", async () => {
    const err = async (r: Response | Error): Promise<unknown> =>
      listSubscriptions(fake([r]).fetchFn, "at");
    expect(await err(json({}, 401))).toEqual({ ok: false, error: "unauthorized" });
    expect(await err(json({}, 403))).toEqual({ ok: false, error: "forbidden" });
    expect(await err(json({}, 429))).toEqual({ ok: false, error: "rate_limited" });
    expect(await err(json({}, 500))).toEqual({ ok: false, error: "http_500" });
    expect(await err(new Response("not json"))).toEqual({ ok: false, error: "bad_response" });
    expect(await err(new Response("null"))).toEqual({ ok: false, error: "bad_response" });
    expect(await err(new Error("down"))).toEqual({ ok: false, error: "network_error" });
  });

  it("maps an error on a later page", async () => {
    const { fetchFn } = fake([page([id(1)], "t"), json({}, 403)]);
    expect(await listSubscriptions(fetchFn, "at")).toEqual({ ok: false, error: "forbidden" });
  });
});

describe("revokeToken", () => {
  it("posts the token and reports success", async () => {
    const { fetchFn, calls } = fake([new Response("{}", { status: 200 })]);
    expect(await revokeToken(fetchFn, "tok")).toBe(true);
    expect(calls[0]?.input).toBe("https://oauth2.googleapis.com/revoke");
    expect(new URLSearchParams(calls[0]?.init?.body as string).get("token")).toBe("tok");
  });

  it("reports failure without throwing", async () => {
    expect(await revokeToken(fake([json({}, 400)]).fetchFn, "tok")).toBe(false);
    expect(await revokeToken(fake([new Error("down")]).fetchFn, "tok")).toBe(false);
  });
});

describe("state", () => {
  const nonce = "abcDEF12_-xyz";
  const now = 1_000_000;

  it("signs as <expiresAt>.<nonce>.<hmac of oauth:...>", async () => {
    const state = await signState("master", now + 600_000, nonce);
    const payload = `${now + 600_000}.${nonce}`;
    expect(state).toBe(
      `${payload}.${createHmac("sha256", "master").update(`oauth:${payload}`).digest("hex")}`,
    );
  });

  it("verifies a fresh state and rejects an expired one", async () => {
    const state = await signState("master", now + 1000, nonce);
    expect(await verifyState("master", state, now)).toBe(true);
    expect(await verifyState("master", state, now + 1000)).toBe(true);
    expect(await verifyState("master", state, now + 1001)).toBe(false);
  });

  it("rejects tampering and the wrong key", async () => {
    const state = await signState("master", now + 1000, nonce);
    const [exp, n, sig] = state.split(".") as [string, string, string];
    expect(await verifyState("other", state, now)).toBe(false);
    expect(await verifyState("master", `${Number(exp) + 5000}.${n}.${sig}`, now)).toBe(false);
    expect(await verifyState("master", `${exp}.${n}x.${sig}`, now)).toBe(false);
    expect(await verifyState("master", `${exp}.${n}.${"0".repeat(64)}`, now)).toBe(false);
  });

  it("rejects malformed states", async () => {
    const good = await signState("master", now + 1000, nonce);
    for (const bad of [
      "",
      "a.b",
      `${good}.extra`,
      "x.abcdefgh." + "0".repeat(64),
      `1.short.${"0".repeat(64)}`,
      `1.${nonce}.zz`,
    ]) {
      expect(await verifyState("master", bad, now)).toBe(false);
    }
  });

  it("refuses to sign an invalid nonce", async () => {
    await expect(signState("master", now, "short")).rejects.toThrow();
    await expect(signState("master", now, "has.dot.in.it")).rejects.toThrow();
  });
});

describe("refreshAccessToken", () => {
  const args = { clientId: "cid", clientSecret: "sec", refreshToken: "rt" };

  it("posts a refresh_token grant and returns the access token", async () => {
    const { fetchFn, calls } = fake([json({ access_token: "new" })]);
    expect(await refreshAccessToken(fetchFn, args)).toEqual({ ok: true, accessToken: "new" });
    expect(calls[0]?.input).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.init?.body as string))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt",
      client_id: "cid",
      client_secret: "sec",
    });
  });

  it("maps errors", async () => {
    expect(
      await refreshAccessToken(fake([json({ error: "invalid_grant" }, 400)]).fetchFn, args),
    ).toEqual({
      ok: false,
      error: "invalid_grant",
    });
    expect(await refreshAccessToken(fake([json({})]).fetchFn, args)).toEqual({
      ok: false,
      error: "bad_response",
    });
    expect(await refreshAccessToken(fake([new Response("x")]).fetchFn, args)).toEqual({
      ok: false,
      error: "bad_response",
    });
    expect(await refreshAccessToken(fake([new Error("down")]).fetchFn, args)).toEqual({
      ok: false,
      error: "network_error",
    });
  });
});
