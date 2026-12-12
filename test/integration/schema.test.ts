import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { migrate, SCHEMA_VERSION } from "../../src/store/schema.ts";
import type { Store } from "../../src/store/store.ts";
import { sha256Hex } from "../../src/util/hash.ts";
import { env, NOW, store } from "./helpers.ts";

beforeEach(async () => {
  await reset();
});

/** The schema exactly as the first deployment created it (v1), with no schema_version. */
const V1 = [
  "DROP TABLE IF EXISTS runs",
  "DROP TABLE IF EXISTS google_tokens",
  "DROP TABLE IF EXISTS channels",
  "DROP TABLE IF EXISTS wanted",
  "DROP TABLE IF EXISTS titles",
  "DROP TABLE IF EXISTS tokens",
  "DELETE FROM kv WHERE key = 'schema_version'",
  `CREATE TABLE titles (
      video_id TEXT PRIMARY KEY, key TEXT NOT NULL, prefix TEXT NOT NULL, status TEXT NOT NULL,
      title TEXT, reason TEXT, detail TEXT, language TEXT, provider TEXT, model TEXT, track TEXT,
      prompt_version INTEGER, attempts INTEGER NOT NULL DEFAULT 0, retry_after INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS titles_prefix ON titles (prefix)",
  `CREATE TABLE tokens (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
      created_at INTEGER NOT NULL, revoked_at INTEGER)`,
];

describe("schema versions", () => {
  it("stamps a fresh database with the newest version", async () => {
    const version = await runInDurableObject(store(), (_i, state) =>
      state.storage.sql.exec("SELECT value FROM kv WHERE key = 'schema_version'").one(),
    );
    expect(version).toEqual({ value: String(SCHEMA_VERSION) });
    expect(SCHEMA_VERSION).toBe(4);
  });

  it("upgrades a v1 database to the newest version and keeps its rows", async () => {
    const hash = await sha256Hex("rt_legacy");
    await runInDurableObject(store(), (_i: Store, state) => {
      const sql = state.storage.sql;
      for (const statement of V1) sql.exec(statement);
      sql.exec(
        `INSERT INTO titles (video_id, key, prefix, status, title, language, attempts, created_at, updated_at)
         VALUES ('legacyvideo', 'k', 'kkkk', 'ok', 'Old title', 'en', 1, 5, 5)`,
      );
      sql.exec(
        "INSERT INTO tokens (id, hash, label, created_at) VALUES ('tk_legacy', ?, 'old phone', 7)",
        hash,
      );
      sql.exec("INSERT INTO counters (key, win, count) VALUES ('g:gen:day', 100, 9)");
      sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES ('breaker_consecutive', '3')");

      migrate(sql);

      expect(sql.exec("SELECT value FROM kv WHERE key = 'schema_version'").one()).toEqual({
        value: String(SCHEMA_VERSION),
      });
      expect(sql.exec("SELECT video_id, title, source FROM titles").one()).toEqual({
        video_id: "legacyvideo",
        title: "Old title",
        source: "server",
      });
      expect(sql.exec("SELECT id, label, role, created_at FROM tokens").one()).toEqual({
        id: "tk_legacy",
        label: "old phone",
        role: "supplier",
        created_at: 7,
      });
      expect(sql.exec("SELECT count FROM counters").one()).toEqual({ count: 9 });
      expect(sql.exec("SELECT value FROM kv WHERE key = 'breaker_consecutive'").one()).toEqual({
        value: "3",
      });
      expect(sql.exec("SELECT COUNT(*) AS n FROM wanted").one()).toEqual({ n: 0 });
      expect(sql.exec("SELECT COUNT(*) AS n FROM channels").one()).toEqual({ n: 0 });
      expect(sql.exec("SELECT COUNT(*) AS n FROM google_tokens").one()).toEqual({ n: 0 });
    });

    // The upgraded token works through the normal API, as a supplier.
    expect((await store().listTokens()).map((t) => [t.id, t.role])).toEqual([
      ["tk_legacy", "supplier"],
    ]);
    expect(
      (
        await store().lookup({
          tokenHash: hash,
          prefix: "kkkk",
          now: NOW,
          publicMode: false,
          readsPerMin: 5,
        })
      ).entries,
    ).toEqual({ k: { title: "Old title" } });
  });

  it("upgrades a v2 database to the newest version and keeps its rows", async () => {
    await runInDurableObject(store(), (_i: Store, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE runs");
      sql.exec("DROP TABLE google_tokens");
      sql.exec("DROP TABLE channels");
      sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES ('schema_version', '2')");
      sql.exec(
        `INSERT INTO titles (video_id, key, prefix, status, title, attempts, created_at, updated_at, source)
         VALUES ('v2video', 'k', 'kkkk', 'ok', 'Kept', 1, 5, 5, 'supplied')`,
      );
      sql.exec(
        "INSERT INTO tokens (id, hash, label, role, created_at) VALUES ('tk_v2', 'h', 'f', 'fetcher', 7)",
      );
      sql.exec(
        "INSERT INTO wanted (video_id, origin, not_before, leased_until, attempts, created_at) VALUES ('wanted1', 'push', 9, 0, 2, 3)",
      );

      migrate(sql);

      expect(sql.exec("SELECT value FROM kv WHERE key = 'schema_version'").one()).toEqual({
        value: String(SCHEMA_VERSION),
      });
      expect(sql.exec("SELECT title, source FROM titles").one()).toEqual({
        title: "Kept",
        source: "supplied",
      });
      expect(sql.exec("SELECT role FROM tokens").one()).toEqual({ role: "fetcher" });
      expect(sql.exec("SELECT origin, not_before, attempts FROM wanted").one()).toEqual({
        origin: "push",
        not_before: 9,
        attempts: 2,
      });
      expect(sql.exec("SELECT COUNT(*) AS n FROM channels").one()).toEqual({ n: 0 });
      expect(sql.exec("SELECT COUNT(*) AS n FROM google_tokens").one()).toEqual({ n: 0 });
    });
  });

  it("upgrades a v3 database by adding the runs table and its indexes, keeping its rows", async () => {
    await runInDurableObject(store(), (_i: Store, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE runs");
      sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES ('schema_version', '3')");
      sql.exec(
        `INSERT INTO titles (video_id, key, prefix, status, title, attempts, created_at, updated_at, source)
         VALUES ('v3video', 'k', 'kkkk', 'ok', 'Kept', 1, 5, 5, 'server')`,
      );

      migrate(sql);

      expect(sql.exec("SELECT value FROM kv WHERE key = 'schema_version'").one()).toEqual({
        value: String(SCHEMA_VERSION),
      });
      expect(sql.exec("SELECT title FROM titles").one()).toEqual({ title: "Kept" });
      expect(sql.exec("SELECT COUNT(*) AS n FROM runs").one()).toEqual({ n: 0 });
      const indexes = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .toArray()
        .map((r) => r.name);
      expect(indexes).toContain("runs_video");
      expect(indexes).toContain("runs_at");
    });
  });

  it("keeps no token, role or address column in the runs table", async () => {
    const columns = await runInDurableObject(store(), (_i: Store, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('runs')")
        .toArray()
        .map((r) => r.name),
    );
    expect(columns.sort()).toEqual(
      [
        "id",
        "video_id",
        "at",
        "origin",
        "source",
        "outcome",
        "reason",
        "detail",
        "title",
        "community",
        "original_title",
        "channel",
        "channel_id",
        "length_s",
        "views",
        "language",
        "track",
        "transcript",
        "transcript_chars",
        "speech_chars",
        "sampled",
        "provider",
        "model",
        "prompt_version",
        "llm_attempts",
        "input_tokens",
        "output_tokens",
        "ms_total",
        "ms_read",
        "ms_llm",
        "steps",
      ].sort(),
    );
  });

  it("is a no-op on a current database, and safe to run again", async () => {
    await store().createToken("keep", NOW, "fetcher");
    await runInDurableObject(store(), (_i: Store, state) => {
      migrate(state.storage.sql);
      migrate(state.storage.sql);
    });
    expect((await store().listTokens()).map((t) => t.role)).toEqual(["fetcher"]);
  });

  it("copes with columns that are already there but no version stamp", async () => {
    await runInDurableObject(store(), (_i: Store, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM kv WHERE key = 'schema_version'");
      migrate(sql);
      expect(sql.exec("SELECT value FROM kv WHERE key = 'schema_version'").one()).toEqual({
        value: String(SCHEMA_VERSION),
      });
    });
  });

  it("treats a damaged version stamp as a database that needs every step", async () => {
    await runInDurableObject(store(), (_i: Store, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES ('schema_version', 'garbage')");
      migrate(sql);
      expect(sql.exec("SELECT value FROM kv WHERE key = 'schema_version'").one()).toEqual({
        value: String(SCHEMA_VERSION),
      });
    });
  });

  it("builds the whole schema in a database that has none", async () => {
    const stub = env.STORE.get(env.STORE.idFromName("empty"));
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      for (const t of [
        "runs",
        "google_tokens",
        "channels",
        "wanted",
        "titles",
        "tokens",
        "counters",
        "kv",
      ]) {
        sql.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      migrate(sql);
      const tables = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((r) => r.name);
      for (const t of [
        "runs",
        "google_tokens",
        "channels",
        "wanted",
        "titles",
        "tokens",
        "counters",
        "kv",
      ]) {
        expect(tables).toContain(t);
      }
    });
  });
});
