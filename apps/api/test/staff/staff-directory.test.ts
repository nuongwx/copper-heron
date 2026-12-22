import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { Kysely, PostgresDialect } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createDb } from "../../src/db/kysely.js";
import { createPool } from "../../src/db/pool.js";
import type { Database } from "../../src/db/schema.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { testClock } from "../../src/time/clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const STAFF_ID = randomUUID();
const GROUP_ID = randomUUID();
const UNREACHED_LIMIT_MS = 600_000;

let t: TestDatabase;
let pool: pg.Pool;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  t = await startTestDatabase();
  await t.owner.db
    .insertInto("dealer_group")
    .values({ id: GROUP_ID, name: "Group A", region: "uk" })
    .execute();
  await t.owner.db
    .insertInto("staff_member")
    .values({ id: STAFF_ID, dealer_group_id: GROUP_ID, display_name: "Riley" })
    .execute();
  pool = createPool(t.app.url, { max: 1, connectionTimeoutMillis: 60_000 });
});

afterAll(async () => {
  await Promise.all(apps.map((app) => app.close()));
  await pool.end();
  await stopTestDatabase(t);
});

async function appWithLimit(limitMs: number): Promise<FastifyInstance> {
  const db = createDb(pool);
  const app = await buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
      DEV_STAND_IN_AUTH: "true",
    }),
    db,
    clock: testClock("2026-12-18T10:00:00Z"),
    random: () => 0.1,
    staffDirectory: createStaffDirectory(db, limitMs),
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
  app.get("/api/_test/whoami", (request) => ({ staff: request.staff }));
  apps.push(app);
  return app;
}

function whoami(app: FastifyInstance) {
  return app.inject({
    method: "GET",
    url: "/api/_test/whoami",
    headers: { "x-dev-staff-id": STAFF_ID },
  });
}

async function sessionLimit(): Promise<unknown> {
  const { rows } = await pool.query<Record<string, unknown>>("show statement_timeout");
  return rows[0].statement_timeout;
}

describe("staff lookup time limit", () => {
  it("a lookup blocked by a table lock answers 503 with Retry-After, then recovers", async () => {
    const hurried = await appWithLimit(100);
    const patient = await appWithLimit(UNREACHED_LIMIT_MS);
    const blocker = await t.owner.pool.connect();
    try {
      await blocker.query("begin");
      await blocker.query("lock table staff_member in access exclusive mode");
      const busy = await whoami(hurried);
      expect(busy.statusCode).toBe(503);
      expect(busy.headers["content-type"]).toContain("application/problem+json");
      expect(busy.headers["retry-after"]).toBe("1");
      expect(busy.json()).toMatchObject({ code: "RESOURCE_BUSY" });
      expect(await sessionLimit()).toBe("0");
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
    const found = await whoami(patient);
    expect(found.statusCode).toBe(200);
    expect(found.json()).toEqual({
      staff: { id: STAFF_ID, dealerGroupId: GROUP_ID, displayName: "Riley", dealershipIds: [] },
    });
    expect(await sessionLimit()).toBe("0");
  });

  it("allows 5 s unless told otherwise, in one lookup", async () => {
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
      log({ query }) {
        statements.push({ sql: query.sql, parameters: query.parameters });
      },
    });
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    try {
      expect(await createStaffDirectory(db).find(STAFF_ID)).toMatchObject({ id: STAFF_ID });
    } finally {
      now.mockRestore();
    }
    const limits = statements.filter((s) => s.sql.includes("statement_timeout"));
    expect(limits.map((s) => s.parameters)).toEqual([["5000"]]);
    expect(statements.filter((s) => s.sql.includes("staff_member"))).toHaveLength(1);
  });
});
