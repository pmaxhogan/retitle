import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  accessConfigured,
  clearAccessCache,
  verifyAccess,
  type Jwk,
} from "../../../src/api/access.ts";
import { base64Url } from "../../../src/util/hash.ts";

const TEAM = "acme.cloudflareaccess.com";
const AUD = "app-aud-tag";
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const enc = new TextEncoder();

interface Pair {
  privateKey: CryptoKey;
  jwk: Jwk;
}

async function makePair(kid: string): Promise<Pair> {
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
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { privateKey: pair.privateKey, jwk: { kty: "RSA", kid, n: exported.n, e: exported.e } };
}

const part = (value: unknown) => base64Url(enc.encode(JSON.stringify(value)));

async function mint(
  pair: Pair,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const head = part({ alg: "RS256", kid: pair.jwk.kid, ...header });
  const body = part({
    iss: `https://${TEAM}`,
    aud: [AUD],
    exp: NOW_S + 600,
    nbf: NOW_S - 60,
    ...claims,
  });
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    enc.encode(`${head}.${body}`),
  );
  return `${head}.${body}.${base64Url(new Uint8Array(sig))}`;
}

const req = (token?: string) =>
  new Request(
    "https://retitle.test/admin",
    token === undefined ? {} : { headers: { "cf-access-jwt-assertion": token } },
  );
const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

let pair: Pair;
let other: Pair;
beforeAll(async () => {
  pair = await makePair("kid-1");
  other = await makePair("kid-1");
});

let fetches: number;
let keys: Jwk[];
const jwks = () => {
  fetches++;
  return Promise.resolve(keys);
};
const verify = (token?: string, e: Record<string, string> = env) =>
  verifyAccess(req(token), e, { jwks, nowMs: NOW_MS });

beforeEach(() => {
  clearAccessCache();
  fetches = 0;
  keys = [pair.jwk];
});

describe("verifyAccess", () => {
  it("accepts a correctly signed assertion for this application", async () => {
    expect(await verify(await mint(pair))).toBe(true);
  });

  it("accepts a string audience and a missing nbf", async () => {
    expect(await verify(await mint(pair, { aud: AUD, nbf: undefined }))).toBe(true);
  });

  it("is off when the team domain or audience is unset", async () => {
    const token = await mint(pair);
    expect(await verify(token, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "" })).toBe(false);
    expect(await verify(token, { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: AUD })).toBe(false);
    expect(await verify(token, {})).toBe(false);
    expect(accessConfigured({})).toBe(false);
    expect(accessConfigured(env)).toBe(true);
  });

  it("accepts a team domain written with a scheme", async () => {
    expect(
      await verify(await mint(pair), { ACCESS_TEAM_DOMAIN: `https://${TEAM}/`, ACCESS_AUD: AUD }),
    ).toBe(true);
  });

  it("rejects a missing header and malformed tokens", async () => {
    expect(await verify(undefined)).toBe(false);
    for (const bad of ["", "a.b", "a.b.c.d", "...", "x".repeat(9000)]) {
      expect(await verify(bad)).toBe(false);
    }
  });

  it("rejects a token that is not RS256 or has no key id", async () => {
    expect(await verify(await mint(pair, {}, { alg: "none" }))).toBe(false);
    expect(await verify(await mint(pair, {}, { alg: "HS256" }))).toBe(false);
    expect(await verify(await mint(pair, {}, { kid: 5 }))).toBe(false);
  });

  it("rejects a signature from a different key, or a tampered payload", async () => {
    expect(await verify(await mint(other))).toBe(false);
    const token = await mint(pair);
    const [head, , sig] = token.split(".");
    expect(
      await verify(
        `${head}.${part({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW_S + 9999 })}.${sig}`,
      ),
    ).toBe(false);
  });

  it("rejects a wrong issuer, a wrong audience and a non-array audience mismatch", async () => {
    expect(await verify(await mint(pair, { iss: "https://evil.cloudflareaccess.com" }))).toBe(
      false,
    );
    expect(await verify(await mint(pair, { aud: ["other-app"] }))).toBe(false);
    expect(await verify(await mint(pair, { aud: "other-app" }))).toBe(false);
  });

  it("enforces the time window with 30 s of tolerance", async () => {
    expect(await verify(await mint(pair, { exp: NOW_S - 10 }))).toBe(true);
    expect(await verify(await mint(pair, { exp: NOW_S - 31 }))).toBe(false);
    expect(await verify(await mint(pair, { nbf: NOW_S + 20 }))).toBe(true);
    expect(await verify(await mint(pair, { nbf: NOW_S + 31 }))).toBe(false);
    expect(await verify(await mint(pair, { exp: undefined }))).toBe(false);
    expect(await verify(await mint(pair, { nbf: "soon" }))).toBe(false);
  });

  it("fails closed when the key set cannot be fetched or has no usable key", async () => {
    const token = await mint(pair);
    const failing = verifyAccess(req(token), env, {
      jwks: () => Promise.reject(new Error("down")),
      nowMs: NOW_MS,
    });
    expect(await failing).toBe(false);
    clearAccessCache();
    keys = [{ kty: "RSA", kid: "kid-1" }, { kty: "EC", kid: "x" }, { kty: "RSA" }];
    expect(await verify(token)).toBe(false);
  });

  it("caches keys, and refetches an unknown key id at most once a minute", async () => {
    const token = await mint(pair);
    expect(await verify(token)).toBe(true);
    expect(await verify(token)).toBe(true);
    expect(fetches).toBe(1);

    const rotated = await makePair("kid-2");
    const rotatedToken = await mint(rotated);
    // Unknown kid right after a fetch: no refetch, so it fails.
    expect(await verify(rotatedToken)).toBe(false);
    expect(fetches).toBe(1);
    // A minute later the key set is refetched and the new key works.
    keys = [pair.jwk, rotated.jwk];
    const later = (t: string) => verifyAccess(req(t), env, { jwks, nowMs: NOW_MS + 61_000 });
    expect(await later(await mint(rotated, { exp: NOW_S + 9999 }))).toBe(true);
    expect(fetches).toBe(2);
  });

  it("reads the real clock when no time is injected", async () => {
    const live = Math.floor(Date.now() / 1000);
    const token = await mint(pair, { exp: live + 600, nbf: live - 60 });
    expect(await verifyAccess(req(token), env, { jwks })).toBe(true);
  });
});

describe("verifyAccess input handling", () => {
  it("rejects segments that are not base64url JSON objects", async () => {
    const good = (await mint(pair)).split(".");
    const junk = base64Url(enc.encode("not json"));
    expect(await verify(`${junk}.${good[1]}.${good[2]}`)).toBe(false);
    expect(await verify(`${good[0]}.${junk}.${good[2]}`)).toBe(false);
    expect(await verify(`${good[0]}.${good[1]}.not base64!`)).toBe(false);
  });
});

describe("the default key source", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the team's certs URL", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      urls.push(url);
      return Promise.resolve(new Response(JSON.stringify({ keys: [pair.jwk] })));
    });
    const token = await mint(pair);
    expect(await verifyAccess(req(token), env, { nowMs: NOW_MS })).toBe(true);
    expect(urls).toEqual([`https://${TEAM}/cdn-cgi/access/certs`]);
  });

  it("fails closed on an error status or a body without keys", async () => {
    const token = await mint(pair);
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("", { status: 503 })));
    expect(await verifyAccess(req(token), env, { nowMs: NOW_MS })).toBe(false);
    clearAccessCache();
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ keys: "x" }))));
    expect(await verifyAccess(req(token), env, { nowMs: NOW_MS })).toBe(false);
  });
});
