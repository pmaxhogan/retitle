import { createHash, createHmac, randomBytes } from "node:crypto";

import type {
  PrecomputeConfig,
  PrecomputeDeps,
  PrecomputeStore,
} from "../../../src/precompute/types.ts";

export const CH = "UCabcdefghijklmnopqrstuv";
export const CH2 = "UCzyxwvutsrqponmlkjihgfe";
export const KEY_B64 = Buffer.alloc(32, 7).toString("base64");
export const NOW = 1_700_000_000_000;

export class FakeStore implements PrecomputeStore {
  masterKey = "master-key-for-tests";
  invites = new Set<string>();
  channels = new Set<string>();
  cap = 1000;
  due = { hub: [] as string[], feeds: [] as string[], google: [] as { id: string; enc: string }[] };
  expired: string[] = [];
  tokens = new Map<string, { id: string; enc: string; manageHash: string }>();
  queued: Array<{ videoId: string; notBefore: number; origin: string }> = [];
  calls: string[] = [];
  verified = new Map<string, number>();
  requested: string[] = [];
  gone: string[] = [];
  polled = new Map<string, number>();
  pulled: Array<{ id: string; ok: boolean }> = [];
  deleted: string[] = [];
  addCalls: Array<{ ids: string[]; source: string }> = [];

  getMasterKey(): Promise<string> {
    return Promise.resolve(this.masterKey);
  }
  checkInvite(hash: string | null, publicMode: boolean): Promise<boolean> {
    return Promise.resolve(publicMode || (hash !== null && this.invites.has(hash)));
  }
  addChannels(ids: string[], source: "manual" | "api") {
    this.addCalls.push({ ids, source });
    let added = 0;
    let dropped = 0;
    for (const id of ids) {
      if (this.channels.has(id)) continue;
      if (this.channels.size >= this.cap) dropped++;
      else {
        this.channels.add(id);
        added++;
      }
    }
    return Promise.resolve({ added, total: this.channels.size, dropped });
  }
  hasChannel(id: string): Promise<boolean> {
    return Promise.resolve(this.channels.has(id));
  }
  dueHubRenewals(_now?: number, _limit?: number): Promise<string[]> {
    return Promise.resolve(this.due.hub);
  }
  markHubRequested(id: string): Promise<void> {
    this.requested.push(id);
    return Promise.resolve();
  }
  markHubVerified(id: string, leaseUntil: number): Promise<void> {
    this.verified.set(id, leaseUntil);
    return Promise.resolve();
  }
  markHubGone(id: string): Promise<void> {
    this.gone.push(id);
    return Promise.resolve();
  }
  dueFeedPolls(): Promise<string[]> {
    return Promise.resolve(this.due.feeds);
  }
  markFeedPolled(id: string, next: number): Promise<void> {
    this.polled.set(id, next);
    return Promise.resolve();
  }
  expireChannels(): Promise<string[]> {
    return Promise.resolve(this.expired);
  }
  enqueueVideos(
    items: { videoId: string; notBefore: number }[],
    origin: "push" | "feed",
  ): Promise<number> {
    for (const i of items) this.queued.push({ ...i, origin });
    return Promise.resolve(items.length);
  }
  saveGoogleToken(row: { id: string; enc: string; manageHash: string }): Promise<void> {
    this.tokens.set(row.id, row);
    return Promise.resolve();
  }
  dueGoogleTokens(): Promise<{ id: string; enc: string }[]> {
    return Promise.resolve(this.due.google);
  }
  markGooglePulled(id: string, _now: number, ok: boolean): Promise<void> {
    this.pulled.push({ id, ok });
    return Promise.resolve();
  }
  deleteGoogleToken(id: string): Promise<void> {
    this.deleted.push(id);
    this.tokens.delete(id);
    return Promise.resolve();
  }
  findGoogleTokenByManageHash(hash: string): Promise<{ id: string; enc: string } | null> {
    for (const t of this.tokens.values()) if (t.manageHash === hash) return Promise.resolve(t);
    return Promise.resolve(null);
  }
}

export interface FetchCall {
  url: string;
  init?: RequestInit;
}

export type Route = (call: FetchCall) => Response | Error | undefined;

export function makeFetch(routes: Route[] = []) {
  const calls: FetchCall[] = [];
  const fetchFn = (url: string, init?: RequestInit): Promise<Response> => {
    const call = { url, init };
    calls.push(call);
    for (const route of routes) {
      const out = route(call);
      if (out instanceof Error) return Promise.reject(out);
      if (out) return Promise.resolve(out);
    }
    return Promise.resolve(new Response("{}", { status: 500 }));
  };
  return { fetchFn, calls };
}

export function makeDeps(
  over: Partial<PrecomputeConfig> = {},
  routes: Route[] = [],
): {
  deps: PrecomputeDeps;
  store: FakeStore;
  calls: FetchCall[];
  logs: Array<Record<string, unknown>>;
} {
  const store = new FakeStore();
  const { fetchFn, calls } = makeFetch(routes);
  const logs: Array<Record<string, unknown>> = [];
  let counter = 0;
  const deps: PrecomputeDeps = {
    store,
    cfg: {
      origin: "https://titles.example.test",
      publicMode: false,
      googleClientId: "cid",
      googleClientSecret: "csecret",
      googleTokenKey: KEY_B64,
      hubLeaseSeconds: 432000,
      feedPollSeconds: 43200,
      ...over,
    },
    fetchFn,
    now: () => NOW,
    randomId: () => `rnd${String(++counter).padStart(2, "0")}${randomBytes(12).toString("hex")}`,
    sha256Hex: (t) => Promise.resolve(createHash("sha256").update(t).digest("hex")),
    log: (e) => logs.push(e),
  };
  return { deps, store, calls, logs };
}

export const sha256 = (t: string): string => createHash("sha256").update(t).digest("hex");

export function sign(secret: string, body: string, alg: "sha1" | "sha256" = "sha1"): string {
  return `${alg}=${createHmac(alg, secret).update(body).digest("hex")}`;
}

export function form(
  fields: Record<string, string>,
  url = "https://titles.example.test/x",
): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

export function atomEntry(videoId: string, channel: string, publishedMs: number): string {
  const iso = new Date(publishedMs).toISOString();
  return `<entry><id>yt:video:${videoId}</id><yt:videoId>${videoId}</yt:videoId><yt:channelId>${channel}</yt:channelId><title>T ${videoId}</title><published>${iso}</published><updated>${iso}</updated></entry>`;
}

export function atomFeed(...entries: string[]): string {
  return `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">${entries.join("")}</feed>`;
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
