import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../src/db/pool.js";
import { isBusyError } from "../../src/http/busy.js";
import { currentTimings, runWithTimings } from "../../src/http/timing-context.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

describe("database access", () => {
  it("every query adds to the request's database time", async () => {
    const dbMs = await runWithTimings(async () => {
      await sql`select pg_sleep(0.02)`.execute(t.app.db);
      await sql`select 1`.execute(t.app.db);
      return currentTimings().dbMs;
    });
    expect(dbMs).toBeGreaterThanOrEqual(20);
  });

  it("a failed query still adds to the request's database time", async () => {
    const { failure, dbMs } = await runWithTimings(async () => {
      const failure: unknown = await sql`select pg_sleep(0.02)::text::int`.execute(t.app.db).then(
        () => null,
        (e: unknown) => e,
      );
      return { failure, dbMs: currentTimings().dbMs };
    });
    expect(failure).toMatchObject({ code: "22P02" });
    expect(dbMs).toBeGreaterThanOrEqual(20);
  });

  it("a wait for a connection past the connect timeout is a busy error", async () => {
    const pool = createPool(t.app.url, { max: 1, connectionTimeoutMillis: 5000 });
    const held = await pool.connect();
    pool.options.connectionTimeoutMillis = 50;
    try {
      const err: unknown = await pool.connect().then(
        (client) => {
          client.release();
          return null;
        },
        (e: unknown) => e,
      );
      expect(err).toMatchObject({ message: "timeout exceeded when trying to connect" });
      expect(isBusyError(err)).toBe(true);
    } finally {
      held.release();
      await pool.end();
    }
  });
});
