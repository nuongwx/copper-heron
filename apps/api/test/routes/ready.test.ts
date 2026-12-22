import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createDb } from "../../src/db/kysely.js";
import { migrateToLatest } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { Database } from "../../src/db/schema.js";
import { testClock } from "../../src/time/clock.js";
import {
  migrateThrough,
  startTestDatabase,
  stopTestDatabase,
  type TestDatabase,
} from "../support/postgres.js";

let t: TestDatabase;

beforeAll(async () => {
  t = await startTestDatabase({ migrated: false });
});

afterAll(() => stopTestDatabase(t));

async function appWith(db: Kysely<Database>): Promise<FastifyInstance> {
  return buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
    }),
    db,
    clock: testClock("2026-12-18T10:00:00Z"),
    random: () => 0.1,
    staffDirectory: { find: () => Promise.resolve(null) },
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
}

async function ready(db: Kysely<Database>): Promise<{ status: number; body: unknown }> {
  const app = await appWith(db);
  try {
    const res = await app.inject({ method: "GET", url: "/ready" });
    return { status: res.statusCode, body: res.json() };
  } finally {
    await app.close();
  }
}

describe("/ready against a real database", () => {
  it("a database with no migrations applied reports migrations pending", async () => {
    expect(await ready(t.app.db)).toEqual({
      status: 503,
      body: { status: "not_ready", reason: "migrations pending" },
    });
  });

  it("a refused connection reports the database unavailable", async () => {
    const pool = createPool("postgres://app:app@127.0.0.1:1/app", {
      max: 1,
      connectionTimeoutMillis: 1000,
    });
    const db = createDb(pool);
    try {
      expect(await ready(db)).toEqual({
        status: 503,
        body: { status: "not_ready", reason: "database unavailable" },
      });
    } finally {
      await db.destroy();
    }
  });

  it("a database one migration behind reports migrations not up to date", async () => {
    await migrateThrough(t.owner.db, "0004_audit_idempotency");
    expect(await ready(t.app.db)).toEqual({
      status: 503,
      body: { status: "not_ready", reason: "migrations not up to date" },
    });
  });

  it("is ready once migrations are applied", async () => {
    await migrateToLatest(t.owner.url);
    expect(await ready(t.app.db)).toEqual({ status: 200, body: { status: "ready" } });
  });
});
