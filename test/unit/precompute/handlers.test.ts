import { describe, it, expect } from "vitest";

import { open, seal } from "../../../src/precompute/crypto.ts";
import {
  handleConnect,
  handleGoogleCallback,
  handleGoogleDisconnect,
  handleGoogleStart,
  handleImport,
  handlePrivacy,
  handleWebSubPush,
  handleWebSubVerify,
  tickPrecompute,
} from "../../../src/precompute/handlers.ts";
import { callbackKey, channelSecret, feedUrl, topicUrl } from "../../../src/precompute/websub.ts";
import {
  CH,
  CH2,
  KEY_B64,
  NOW,
  atomEntry,
  atomFeed,
  form,
  json,
  makeDeps,
  sha256,
  sign,
} from "./helpers.ts";
import type { Route } from "./helpers.ts";

const id = (n: number): string => `UC${String(n).padStart(22, "0")}`;
const TOKEN = "invite-token-123";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SUBS_PREFIX = "https://www.googleapis.com/youtube/v3/subscriptions";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const HUB = "https://pubsubhubbub.appspot.com/subscribe";

const onUrl =
  (prefix: string, make: () => Response | Error): Route =>
  (call) =>
    call.url.startsWith(prefix) ? make() : undefined;

const subsPage = (ids: string[]): Response =>
  json({ items: ids.map((c) => ({ snippet: { resourceId: { channelId: c } } })) });

describe("handleConnect / handlePrivacy", () => {
  it("renders the connect page with security headers", async () => {
    const { deps } = makeDeps();
    const res = handleConnect(new Request("https://x.test/connect"), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("content-security-policy")).not.toContain("form-action");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    // A proxy in front may not add a script of its own to the page.
    expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
    const body = await res.text();
    expect(body).toContain("/connect/google/start");
  });

  it("omits Google when not fully configured, and rejects other methods", async () => {
    const { deps } = makeDeps({ googleTokenKey: undefined });
    const body = await handleConnect(new Request("https://x.test/connect"), deps).text();
    expect(body).not.toContain("/connect/google/start");
    expect(handleConnect(form({}), deps).status).toBe(405);
  });

  it("serves the privacy page with the repo link", async () => {
    const res = handlePrivacy(new Request("https://x.test/privacy"), "https://example.test/r");
    expect(await res.text()).toContain("https://example.test/r");
    expect(handlePrivacy(form({}), "x").status).toBe(405);
  });
});

describe("handleImport", () => {
  const post = (fields: Record<string, string>): Request => form(fields);

  it("refuses without a valid invite", async () => {
    const { deps, store } = makeDeps();
    expect((await handleImport(post({ text: CH }), deps)).status).toBe(403);
    expect((await handleImport(post({ token: "nope", text: CH }), deps)).status).toBe(403);
    expect(store.channels.size).toBe(0);
  });

  it("imports with a valid invite and reports counts without echoing ids", async () => {
    const { deps, store } = makeDeps();
    store.invites.add(sha256(TOKEN));
    store.channels.add(CH);
    const text = `${CH}\n${CH2}\n@somehandle\nhttps://www.youtube.com/c/Old`;
    const res = await handleImport(post({ token: ` ${TOKEN} `, text }), deps);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Added 1 new channels.");
    expect(body).toContain("1 were already on the list.");
    expect(body).toContain("2 entries looked like channels but have no id");
    expect(body).not.toContain(CH);
    expect(body).not.toContain(CH2);
    expect(store.addCalls[0]?.source).toBe("manual");
  });

  it("works without a token in public mode", async () => {
    const { deps, store } = makeDeps({ publicMode: true });
    expect((await handleImport(post({ text: CH }), deps)).status).toBe(200);
    expect(store.channels.has(CH)).toBe(true);
  });

  it("reports ids the store dropped and ids over the 2000 cap", async () => {
    const { deps, store } = makeDeps({ publicMode: true });
    store.cap = 3;
    const ids = Array.from({ length: 2100 }, (_, i) => id(i)).join("\n");
    const res = await handleImport(post({ text: ids }), deps);
    const body = await res.text();
    expect(store.addCalls[0]?.ids).toHaveLength(2000);
    expect(body).toContain("Added 3 new channels.");
    expect(body).toContain("were not added because of list limits");
    expect(body).toContain(`${1997 + 100} were not added`);
  });

  it("answers 400 when there is nothing to import", async () => {
    const { deps, store } = makeDeps({ publicMode: true });
    const res = await handleImport(post({ text: "@only-a-handle" }), deps);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("1 entries looked like channels");
    expect(store.addCalls).toHaveLength(0);
  });

  it("rejects oversized bodies and wrong methods", async () => {
    const { deps } = makeDeps({ publicMode: true });
    const big = form({ text: "x".repeat(420_000) });
    expect((await handleImport(big, deps)).status).toBe(413);
    const declared = new Request("https://x.test/x", {
      method: "POST",
      headers: { "content-length": "999999" },
      body: "text=a",
    });
    expect((await handleImport(declared, deps)).status).toBe(413);
    expect((await handleImport(new Request("https://x.test/x"), deps)).status).toBe(405);
  });

  it("truncates the pasted text at 400 KB", async () => {
    const { deps, store } = makeDeps({ publicMode: true });
    const text = `${CH}\n${" ".repeat(401_000 - 26)}\n${CH2}`;
    await handleImport(form({ text }), deps);
    expect(store.channels.has(CH)).toBe(true);
    expect(store.channels.has(CH2)).toBe(false);
  });

  it("does not log ids", async () => {
    const { deps, logs } = makeDeps({ publicMode: true });
    await handleImport(post({ text: CH }), deps);
    expect(JSON.stringify(logs)).not.toContain(CH);
  });
});

describe("google sign-in", () => {
  async function start(deps: ReturnType<typeof makeDeps>["deps"]): Promise<string> {
    (deps.store as unknown as { invites: Set<string> }).invites.add(sha256(TOKEN));
    const res = await handleGoogleStart(form({ token: TOKEN }), deps);
    expect(res.status).toBe(302);
    return new URL(res.headers.get("location") ?? "").searchParams.get("state") ?? "";
  }
  const cb = (state: string, extra = "code=thecode"): Request =>
    new Request(
      `https://titles.example.test/connect/google/callback?state=${encodeURIComponent(state)}&${extra}`,
    );

  it("returns 404 when Google is not enabled", async () => {
    const { deps } = makeDeps({ googleClientSecret: undefined });
    expect((await handleGoogleStart(form({}), deps)).status).toBe(404);
    expect((await handleGoogleCallback(cb("x"), deps)).status).toBe(404);
    expect((await handleGoogleDisconnect(form({}), deps)).status).toBe(404);
  });

  it("start refuses a bad invite and wrong methods", async () => {
    const { deps } = makeDeps();
    expect((await handleGoogleStart(form({ token: "bad" }), deps)).status).toBe(403);
    expect((await handleGoogleStart(new Request("https://x.test/x"), deps)).status).toBe(405);
    const big = form({ token: "x".repeat(420_000) });
    expect((await handleGoogleStart(big, deps)).status).toBe(413);
  });

  it("start redirects to Google with a signed state that carries no token", async () => {
    const { deps, store } = makeDeps();
    store.invites.add(sha256(TOKEN));
    const res = await handleGoogleStart(form({ token: TOKEN }), deps);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://titles.example.test/connect/google/callback",
    );
    expect(location.searchParams.get("access_type")).toBe("offline");
    expect(location.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/youtube.readonly",
    );
    expect(location.searchParams.get("state")).not.toContain(TOKEN);
  });

  it("start fails cleanly when the random id is unusable", async () => {
    const { deps, store } = makeDeps({ publicMode: true });
    store.invites.add(sha256(TOKEN));
    deps.randomId = () => "!!";
    expect((await handleGoogleStart(form({}), deps)).status).toBe(500);
  });

  it("callback stores a sealed token and shows the manage code once", async () => {
    const { deps, store, calls } = makeDeps({}, [
      onUrl(TOKEN_URL, () => json({ access_token: "at", refresh_token: "rt-secret" })),
      onUrl(SUBS_PREFIX, () => subsPage([CH, CH2])),
    ]);
    store.invites.add(sha256(TOKEN));
    const state = await start(deps);
    const res = await handleGoogleCallback(cb(state), deps);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Found 2 subscriptions; 2 were new.");
    expect(store.addCalls.at(-1)?.source).toBe("api");
    expect(store.tokens.size).toBe(1);
    const row = [...store.tokens.values()][0]!;
    expect(row.enc).not.toContain("rt-secret");
    expect(await open(KEY_B64, row.enc)).toBe("rt-secret");
    const code = /<code class="code">([^<]+)<\/code>/.exec(body)?.[1];
    expect(code).toBeTruthy();
    expect(row.manageHash).toBe(sha256(code!));
    expect(body).not.toContain(row.manageHash);
    expect(calls.some((c) => c.url === REVOKE_URL)).toBe(false);
  });

  it("callback rejects a tampered, expired or missing state", async () => {
    const { deps, store, calls } = makeDeps();
    store.invites.add(sha256(TOKEN));
    const state = await start(deps);
    const parts = state.split(".");
    const tampered = `${Number(parts[0]) + 1}.${parts[1]}.${parts[2]}`;
    expect((await handleGoogleCallback(cb(tampered), deps)).status).toBe(400);
    expect((await handleGoogleCallback(cb(""), deps)).status).toBe(400);
    expect((await handleGoogleCallback(cb("a.b.c"), deps)).status).toBe(400);
    deps.now = () => NOW + 11 * 60_000;
    expect((await handleGoogleCallback(cb(state), deps)).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(store.tokens.size).toBe(0);
    expect((await handleGoogleCallback(form({}), deps)).status).toBe(405);
  });

  it("callback handles a denied consent or a missing code", async () => {
    const { deps } = makeDeps();
    const state = await start(deps);
    expect((await handleGoogleCallback(cb(state, "error=access_denied"), deps)).status).toBe(400);
    expect((await handleGoogleCallback(cb(state, ""), deps)).status).toBe(400);
  });

  it("callback fails when the code exchange fails", async () => {
    const { deps, store } = makeDeps({}, [
      onUrl(TOKEN_URL, () => json({ error: "invalid_grant" }, 400)),
    ]);
    const state = await start(deps);
    const res = await handleGoogleCallback(cb(state), deps);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("invalid_grant");
    expect(store.tokens.size).toBe(0);
  });

  it("callback without a refresh token stores nothing and revokes the access token", async () => {
    const { deps, store, calls } = makeDeps({}, [
      onUrl(TOKEN_URL, () => json({ access_token: "at" })),
      onUrl(REVOKE_URL, () => new Response("{}")),
    ]);
    const state = await start(deps);
    const res = await handleGoogleCallback(cb(state), deps);
    expect(res.status).toBe(400);
    expect(store.tokens.size).toBe(0);
    expect(store.channels.size).toBe(0);
    expect(calls.some((c) => c.url === REVOKE_URL)).toBe(true);
  });

  it("callback stores nothing when subscriptions cannot be read", async () => {
    const { deps, store, calls } = makeDeps({}, [
      onUrl(TOKEN_URL, () => json({ access_token: "at", refresh_token: "rt" })),
      onUrl(SUBS_PREFIX, () => json({}, 403)),
      onUrl(REVOKE_URL, () => new Response("{}")),
    ]);
    const state = await start(deps);
    expect((await handleGoogleCallback(cb(state), deps)).status).toBe(400);
    expect(store.tokens.size).toBe(0);
    expect(calls.some((c) => c.url === REVOKE_URL)).toBe(true);
  });

  it("callback cleans up when saving throws", async () => {
    const { deps, store, calls } = makeDeps({}, [
      onUrl(TOKEN_URL, () => json({ access_token: "at", refresh_token: "rt" })),
      onUrl(SUBS_PREFIX, () => subsPage([CH])),
      onUrl(REVOKE_URL, () => new Response("{}")),
    ]);
    store.saveGoogleToken = () => Promise.reject(new Error("db down"));
    const state = await start(deps);
    expect((await handleGoogleCallback(cb(state), deps)).status).toBe(400);
    expect(calls.some((c) => c.url === REVOKE_URL)).toBe(true);
  });

  it("callback mentions a truncated subscription list", async () => {
    const many = Array.from({ length: 3 }, (_, i) => id(i));
    const { deps } = makeDeps({}, [
      onUrl(TOKEN_URL, () => json({ access_token: "at", refresh_token: "rt" })),
      onUrl(SUBS_PREFIX, () => subsPage(many)),
    ]);
    const state = await start(deps);
    expect(await (await handleGoogleCallback(cb(state), deps)).text()).toContain("3 subscriptions");
  });

  describe("disconnect", () => {
    async function connected() {
      const made = makeDeps({}, [onUrl(REVOKE_URL, () => new Response("{}"))]);
      const enc = await seal(KEY_B64, "rt-secret");
      made.store.tokens.set("row1", { id: "row1", enc, manageHash: sha256("manage-code") });
      return made;
    }

    it("revokes at Google, deletes and answers neutrally", async () => {
      const { deps, store, calls } = await connected();
      const res = await handleGoogleDisconnect(form({ code: " manage-code " }), deps);
      expect(res.status).toBe(200);
      expect(store.deleted).toEqual(["row1"]);
      const revoke = calls.find((c) => c.url === REVOKE_URL);
      expect(new URLSearchParams(revoke?.init?.body as string).get("token")).toBe("rt-secret");
    });

    it("answers the same for an unknown or empty code", async () => {
      const { deps, store, calls } = await connected();
      const known = await (
        await handleGoogleDisconnect(form({ code: "manage-code" }), deps)
      ).text();
      const unknown = await (await handleGoogleDisconnect(form({ code: "wrong" }), deps)).text();
      const empty = await (await handleGoogleDisconnect(form({}), deps)).text();
      expect(unknown).toBe(known);
      expect(empty).toBe(known);
      expect(store.deleted).toEqual(["row1"]);
      expect(calls.filter((c) => c.url === REVOKE_URL)).toHaveLength(1);
    });

    it("still deletes when the token cannot be opened, and survives store errors", async () => {
      const { deps, store } = await connected();
      store.tokens.get("row1")!.enc = "garbage";
      await handleGoogleDisconnect(form({ code: "manage-code" }), deps);
      expect(store.deleted).toEqual(["row1"]);
      store.findGoogleTokenByManageHash = () => Promise.reject(new Error("db"));
      expect((await handleGoogleDisconnect(form({ code: "manage-code" }), deps)).status).toBe(200);
    });

    it("rejects wrong methods and oversized bodies", async () => {
      const { deps } = await connected();
      expect((await handleGoogleDisconnect(new Request("https://x.test/x"), deps)).status).toBe(
        405,
      );
      expect((await handleGoogleDisconnect(form({ code: "x".repeat(420_000) }), deps)).status).toBe(
        413,
      );
    });
  });
});

describe("handleWebSubVerify", () => {
  const verify = async (params: Record<string, string>, k?: string): Promise<Request> => {
    const key = k ?? (await callbackKey("master-key-for-tests", CH));
    const q = new URLSearchParams({ ...params, k: key });
    return new Request(`https://titles.example.test/websub/${CH}?${q.toString()}`);
  };
  const ok = { "hub.mode": "subscribe", "hub.topic": topicUrl(CH), "hub.challenge": "chal-123" };

  it("echoes the challenge for a known channel and records the lease", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const res = await handleWebSubVerify(
      await verify({ ...ok, "hub.lease_seconds": "7200" }),
      CH,
      deps,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("chal-123");
    expect(store.verified.get(CH)).toBe(NOW + 7_200_000);
  });

  it("uses the configured lease when the hub sends none", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    await handleWebSubVerify(await verify(ok), CH, deps);
    expect(store.verified.get(CH)).toBe(NOW + 432_000_000);
  });

  it("answers 404 for an unknown channel, wrong topic, bad id, bad mode or method", async () => {
    const { deps, store } = makeDeps();
    expect((await handleWebSubVerify(await verify(ok), CH, deps)).status).toBe(404);
    store.channels.add(CH);
    expect(
      (await handleWebSubVerify(await verify({ ...ok, "hub.topic": topicUrl(CH2) }), CH, deps))
        .status,
    ).toBe(404);
    expect(
      (await handleWebSubVerify(await verify({ ...ok, "hub.topic": feedUrl(CH) }), CH, deps))
        .status,
    ).toBe(404);
    expect(
      (await handleWebSubVerify(await verify({ ...ok, "hub.mode": "denied" }), CH, deps)).status,
    ).toBe(404);
    expect((await handleWebSubVerify(await verify(ok), "../etc", deps)).status).toBe(404);
    expect((await handleWebSubVerify(form({}), CH, deps)).status).toBe(405);
    expect(store.verified.size).toBe(0);
  });

  it("allows unsubscribe only when the channel is gone", async () => {
    const { deps, store } = makeDeps();
    const unsub = await verify({ ...ok, "hub.mode": "unsubscribe" });
    store.channels.add(CH);
    expect((await handleWebSubVerify(unsub, CH, deps)).status).toBe(404);
    store.channels.delete(CH);
    const res = await handleWebSubVerify(unsub, CH, deps);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("chal-123");
    expect(store.verified.size).toBe(0);
  });
});

describe("handleWebSubPush", () => {
  const push = async (
    deps: ReturnType<typeof makeDeps>["deps"],
    body: string,
    header: string | null | "good",
    channel = CH,
    key?: string,
  ): Promise<Response> => {
    const secret = await channelSecret(await deps.store.getMasterKey(), channel);
    const headers: Record<string, string> = {};
    const value = header === "good" ? sign(secret, body) : header;
    if (value) headers["x-hub-signature"] = value;
    return handleWebSubPush(
      new Request(
        `https://titles.example.test/websub/${channel}?k=${key ?? (await callbackKey(await deps.store.getMasterKey(), channel))}`,
        { method: "POST", headers, body },
      ),
      channel,
      deps,
    );
  };

  it("queues fresh entries for the channel with a caption-wait delay", async () => {
    const { deps, store, logs } = makeDeps();
    store.channels.add(CH);
    const published = NOW - 60_000;
    const body = atomFeed(atomEntry("aaaaaaaaaaa", CH, published));
    const res = await push(deps, body, "good");
    expect(res.status).toBe(204);
    expect(store.queued).toEqual([
      {
        videoId: "aaaaaaaaaaa",
        notBefore: Math.floor(published / 1000) * 1000 + 20 * 60_000,
        origin: "push",
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain("aaaaaaaaaaa");
  });

  it("skips old entries, other channels' entries and duplicates", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const body = atomFeed(
      atomEntry("oldoldoldol", CH, NOW - 4 * 24 * 3_600_000),
      atomEntry("otheroother", CH2, NOW),
      atomEntry("freshfresh1", CH, NOW),
      atomEntry("freshfresh1", CH, NOW),
    );
    await push(deps, body, "good");
    expect(store.queued.map((q) => q.videoId)).toEqual(["freshfresh1"]);
  });

  it("queues nothing for a Short", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const short = atomEntry("shortshort1", CH, NOW).replace(
      "<published>",
      '<link rel="alternate" href="https://www.youtube.com/shorts/shortshort1"/><published>',
    );
    await push(deps, atomFeed(short, atomEntry("freshfresh1", CH, NOW)), "good");
    expect(store.queued.map((q) => q.videoId)).toEqual(["freshfresh1"]);
  });

  it("answers 204 and does nothing for a bad, missing or wrong-algorithm signature", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const body = atomFeed(atomEntry("aaaaaaaaaaa", CH, NOW));
    expect((await push(deps, body, "sha1=" + "0".repeat(40))).status).toBe(204);
    expect((await push(deps, body, null)).status).toBe(204);
    expect((await push(deps, body, sign("other-secret", body))).status).toBe(204);
    expect(store.queued).toHaveLength(0);
  });

  it("accepts a sha256 signature", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const body = atomFeed(atomEntry("aaaaaaaaaaa", CH, NOW));
    const secret = await channelSecret(store.masterKey, CH);
    await push(deps, body, sign(secret, body, "sha256"));
    expect(store.queued).toHaveLength(1);
  });

  it("ignores a deleted-entry push and pushes for unknown channels", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const deleted = `<feed><at:deleted-entry ref="yt:video:aaaaaaaaaaa" when="2020-01-01T00:00:00+00:00"/></feed>`;
    expect((await push(deps, deleted, "good")).status).toBe(204);
    expect(store.queued).toHaveLength(0);
    store.channels.clear();
    await push(deps, atomFeed(atomEntry("aaaaaaaaaaa", CH, NOW)), "good");
    expect(store.queued).toHaveLength(0);
  });

  it("is 204 for oversized bodies, bad ids and store failures; 405 for GET", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const big = "x".repeat(1024 * 1024 + 1);
    expect((await push(deps, big, "good")).status).toBe(204);
    const declared = new Request("https://x.test/w", {
      method: "POST",
      headers: { "content-length": String(2 * 1024 * 1024) },
      body: "x",
    });
    expect((await handleWebSubPush(declared, CH, deps)).status).toBe(204);
    expect((await handleWebSubPush(declared, "bad", deps)).status).toBe(204);
    store.enqueueVideos = () => Promise.reject(new Error("db"));
    expect((await push(deps, atomFeed(atomEntry("aaaaaaaaaaa", CH, NOW)), "good")).status).toBe(
      204,
    );
    expect((await handleWebSubPush(new Request("https://x.test/w"), CH, deps)).status).toBe(405);
  });
});

describe("callback key and body caps", () => {
  const params = { "hub.mode": "subscribe", "hub.topic": topicUrl(CH), "hub.challenge": "c1" };
  const url = (k?: string, extra: Record<string, string> = {}): Request =>
    new Request(
      `https://titles.example.test/websub/${CH}?${new URLSearchParams({ ...params, ...extra, ...(k === undefined ? {} : { k }) }).toString()}`,
    );

  it("derives a 32-hex key distinct from the push secret", async () => {
    const key = await callbackKey("m", CH);
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).not.toBe((await channelSecret("m", CH)).slice(0, 32));
    expect(key).not.toBe(await callbackKey("m", CH2));
    expect(key).not.toBe(await callbackKey("other", CH));
  });

  it("verification without or with a wrong key is 404 for known and unknown channels alike", async () => {
    const { deps, store } = makeDeps();
    const good = await callbackKey(store.masterKey, CH);
    const wrong = [undefined, "", "0".repeat(32), good.slice(0, 31), good + "0"];
    for (const known of [true, false]) {
      if (known) store.channels.add(CH);
      for (const k of wrong) {
        expect((await handleWebSubVerify(url(k), CH, deps)).status).toBe(404);
      }
    }
    expect(store.verified.size).toBe(0);
    const unsub = { "hub.mode": "unsubscribe" };
    store.channels.clear();
    expect((await handleWebSubVerify(url(undefined, unsub), CH, deps)).status).toBe(404);
    expect((await handleWebSubVerify(url(good, unsub), CH, deps)).status).toBe(200);
  });

  it("clamps the lease to [3600, configured lease]", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const k = await callbackKey(store.masterKey, CH);
    const lease = async (value: string): Promise<number | undefined> => {
      await handleWebSubVerify(url(k, { "hub.lease_seconds": value }), CH, deps);
      return store.verified.get(CH);
    };
    expect(await lease("9999999999")).toBe(NOW + 432_000_000);
    expect(await lease("0")).toBe(NOW + 3_600_000);
    expect(await lease("86400")).toBe(NOW + 86_400_000);
  });

  it("push with a missing or wrong key is ignored", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const body = atomFeed(atomEntry("aaaaaaaaaaa", CH, NOW));
    const secret = await channelSecret(store.masterKey, CH);
    for (const q of ["", "?k=", `?k=${"0".repeat(32)}`]) {
      const res = await handleWebSubPush(
        new Request(`https://titles.example.test/websub/${CH}${q}`, {
          method: "POST",
          headers: { "x-hub-signature": sign(secret, body) },
          body,
        }),
        CH,
        deps,
      );
      expect(res.status).toBe(204);
    }
    expect(store.queued).toHaveLength(0);
  });

  const chunked = (chunks: string[], pulled: { n: number }): ReadableStream<Uint8Array> => {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream({
      pull(controller) {
        if (i >= chunks.length) return controller.close();
        pulled.n++;
        controller.enqueue(enc.encode(chunks[i++]));
      },
    });
  };

  it("stops reading a chunked form body past the cap", async () => {
    const { deps } = makeDeps({ publicMode: true });
    const pulled = { n: 0 };
    const chunk = "x".repeat(100_000);
    const req = new Request("https://x.test/x", {
      method: "POST",
      body: chunked(
        Array.from({ length: 200 }, () => chunk),
        pulled,
      ),
      duplex: "half",
    } as RequestInit);
    expect((await handleImport(req, deps)).status).toBe(413);
    expect(pulled.n).toBeLessThan(20);
  });

  it("reads a chunked body that fits", async () => {
    const { deps, store } = makeDeps({ publicMode: true });
    const req = new Request("https://x.test/x", {
      method: "POST",
      body: chunked(["text=", CH, "%0A", CH2], { n: 0 }),
      duplex: "half",
    } as RequestInit);
    expect((await handleImport(req, deps)).status).toBe(200);
    expect(store.channels.size).toBe(2);
  });

  it("ignores a chunked push past 1 MB before checking the signature", async () => {
    const { deps, store } = makeDeps();
    store.channels.add(CH);
    const pulled = { n: 0 };
    const k = await callbackKey(store.masterKey, CH);
    const req = new Request(`https://titles.example.test/websub/${CH}?k=${k}`, {
      method: "POST",
      body: chunked(
        Array.from({ length: 100 }, () => "y".repeat(100_000)),
        pulled,
      ),
      duplex: "half",
    } as RequestInit);
    expect((await handleWebSubPush(req, CH, deps)).status).toBe(204);
    expect(pulled.n).toBeLessThan(20);
    expect(store.queued).toHaveLength(0);
  });

  it("handles an empty body", async () => {
    const { deps } = makeDeps({ publicMode: true });
    expect(
      (await handleImport(new Request("https://x.test/x", { method: "POST" }), deps)).status,
    ).toBe(400);
  });
});

describe("tickPrecompute", () => {
  const feedRoute =
    (channel: string, make: () => Response | Error): Route =>
    (call) =>
      call.url === feedUrl(channel) ? make() : undefined;
  const hubRoute =
    (status: number): Route =>
    (call) =>
      call.url === HUB ? new Response(null, { status }) : undefined;

  it("subscribes due channels, marks them requested and counts failures", async () => {
    const { deps, store, calls } = makeDeps({}, [
      (call) => {
        if (call.url !== HUB) return undefined;
        const body = new URLSearchParams(call.init?.body as string);
        return new Response(null, { status: body.get("hub.topic") === topicUrl(CH2) ? 400 : 202 });
      },
    ]);
    store.due.hub = [CH, CH2];
    const r = await tickPrecompute(deps);
    expect(r.hubRequested).toBe(1);
    expect(r.hubFailed).toBe(1);
    expect(store.requested).toEqual([CH, CH2]);
    const body = new URLSearchParams(calls[0]?.init?.body as string);
    expect(body.get("hub.callback")).toBe(
      `https://titles.example.test/websub/${CH}?k=${await callbackKey(store.masterKey, CH)}`,
    );
    expect(body.get("hub.callback")).toMatch(
      /^https:\/\/titles\.example\.test\/websub\/UC[A-Za-z0-9_-]{22}\?k=[0-9a-f]{32}$/,
    );
    expect(body.get("hub.secret")).toBe(await channelSecret(store.masterKey, CH));
    expect(body.get("hub.mode")).toBe("subscribe");
  });

  it("unsubscribes expired channels best effort", async () => {
    const { deps, store, calls } = makeDeps({}, [hubRoute(202)]);
    store.expired = [CH, CH2];
    const r = await tickPrecompute(deps);
    expect(r.unsubscribed).toBe(2);
    expect(new URLSearchParams(calls[0]?.init?.body as string).get("hub.mode")).toBe("unsubscribe");
  });

  it("polls feeds, queues fresh entries and reschedules with jitter", async () => {
    const { deps, store } = makeDeps({}, [
      feedRoute(
        CH,
        () =>
          new Response(
            atomFeed(
              atomEntry("aaaaaaaaaaa", CH, NOW - 3600_000),
              atomEntry("oldoldoldol", CH, NOW - 5 * 24 * 3_600_000),
            ),
          ),
      ),
    ]);
    store.due.feeds = [CH];
    const r = await tickPrecompute(deps);
    expect(r.feedsPolled).toBe(1);
    expect(r.queued).toBe(1);
    expect(store.queued[0]).toMatchObject({
      videoId: "aaaaaaaaaaa",
      origin: "feed",
      notBefore: NOW,
    });
    const next = store.polled.get(CH) ?? 0;
    expect(next).toBeGreaterThanOrEqual(NOW + 43_200_000);
    expect(next).toBeLessThan(NOW + 43_200_000 * 1.25);
  });

  it("marks a 404 feed gone and reschedules other failures", async () => {
    const { deps, store } = makeDeps({}, [
      feedRoute(CH, () => new Response("", { status: 404 })),
      feedRoute(CH2, () => new Response("", { status: 503 })),
      feedRoute(id(3), () => new Error("down")),
    ]);
    store.due.feeds = [CH, CH2, id(3)];
    const r = await tickPrecompute(deps);
    expect(r.feedsGone).toBe(1);
    expect(r.feedErrors).toBe(2);
    expect(store.gone).toEqual([CH]);
    expect([...store.polled.keys()]).toEqual([CH2, id(3)]);
  });

  it("keeps going when a store call throws", async () => {
    const { deps, store, logs } = makeDeps({}, [feedRoute(CH, () => new Response(atomFeed()))]);
    store.due.feeds = [CH, CH2];
    store.markFeedPolled = () => Promise.reject(new Error("db"));
    const r = await tickPrecompute(deps);
    expect(r.feedErrors).toBeGreaterThan(0);
    store.expireChannels = () => Promise.reject(new Error("db"));
    store.dueHubRenewals = () => Promise.reject(new Error("db"));
    store.dueFeedPolls = () => Promise.reject(new Error("db"));
    store.dueGoogleTokens = () => Promise.reject(new Error("db"));
    await expect(tickPrecompute(deps)).resolves.toBeDefined();
    expect(logs.filter((l) => String(l["event"]).endsWith("_error")).length).toBe(4);
  });

  it("counts a hub request that throws as failed", async () => {
    const { deps, store } = makeDeps();
    store.due.hub = [CH];
    store.getMasterKey = () => Promise.reject(new Error("db"));
    const r = await tickPrecompute(deps);
    expect(r.hubFailed).toBe(1);
  });

  describe("google pulls", () => {
    const refreshRoute = (make: () => Response): Route => onUrl(TOKEN_URL, make);

    it("refreshes, merges subscriptions and marks the pull ok", async () => {
      const { deps, store, calls } = makeDeps({}, [
        refreshRoute(() => json({ access_token: "fresh" })),
        onUrl(SUBS_PREFIX, () => subsPage([CH])),
      ]);
      store.due.google = [{ id: "row1", enc: await seal(KEY_B64, "rt") }];
      const r = await tickPrecompute(deps);
      expect(r.googlePulled).toBe(1);
      expect(store.channels.has(CH)).toBe(true);
      expect(store.addCalls[0]?.source).toBe("api");
      expect(store.pulled).toEqual([{ id: "row1", ok: true }]);
      expect(new URLSearchParams(calls[0]?.init?.body as string).get("refresh_token")).toBe("rt");
    });

    it("deletes the token on invalid_grant", async () => {
      const { deps, store } = makeDeps({}, [
        refreshRoute(() => json({ error: "invalid_grant" }, 400)),
      ]);
      store.due.google = [{ id: "row1", enc: await seal(KEY_B64, "rt") }];
      const r = await tickPrecompute(deps);
      expect(r.googleRevoked).toBe(1);
      expect(store.deleted).toEqual(["row1"]);
    });

    it("marks other failures without deleting", async () => {
      const { deps, store } = makeDeps({}, [refreshRoute(() => json({}, 500))]);
      store.due.google = [{ id: "row1", enc: await seal(KEY_B64, "rt") }];
      const r = await tickPrecompute(deps);
      expect(r.googleFailed).toBe(1);
      expect(store.pulled).toEqual([{ id: "row1", ok: false }]);
      expect(store.deleted).toEqual([]);
    });

    it("marks a failed subscription read and an unreadable token", async () => {
      const { deps, store } = makeDeps({}, [
        refreshRoute(() => json({ access_token: "fresh" })),
        onUrl(SUBS_PREFIX, () => json({}, 403)),
      ]);
      store.due.google = [
        { id: "row1", enc: await seal(KEY_B64, "rt") },
        { id: "row2", enc: "garbage" },
      ];
      const r = await tickPrecompute(deps);
      expect(r.googleFailed).toBe(2);
      expect(store.pulled).toEqual([
        { id: "row1", ok: false },
        { id: "row2", ok: false },
      ]);
    });

    it("counts a throwing store as failed and skips the step when Google is off", async () => {
      const { deps, store } = makeDeps({}, [
        refreshRoute(() => json({ access_token: "fresh" })),
        onUrl(SUBS_PREFIX, () => subsPage([CH])),
      ]);
      store.due.google = [{ id: "row1", enc: await seal(KEY_B64, "rt") }];
      store.addChannels = () => Promise.reject(new Error("db"));
      expect((await tickPrecompute(deps)).googleFailed).toBe(1);

      const off = makeDeps({ googleTokenKey: undefined });
      off.store.due.google = [{ id: "row1", enc: "x" }];
      const r = await tickPrecompute(off.deps);
      expect(r.googlePulled + r.googleFailed + r.googleRevoked).toBe(0);
      expect(off.store.pulled).toEqual([]);
    });
  });

  it("honours the budget and logs counts without ids", async () => {
    const { deps, store, logs } = makeDeps({}, [hubRoute(202)]);
    let seen = 0;
    store.dueHubRenewals = (_now: number, limit: number) => {
      seen = limit;
      return Promise.resolve([CH]);
    };
    await tickPrecompute(deps, { hub: 7, feeds: 1, google: 1 });
    expect(seen).toBe(7);
    const tick = logs.find((l) => l["event"] === "precompute.tick");
    expect(tick?.["hubRequested"]).toBe(1);
    expect(JSON.stringify(logs)).not.toContain(CH);
  });
});
