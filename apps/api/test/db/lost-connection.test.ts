import { once } from "node:events";
import { sql, type Kysely } from "kysely";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/kysely.js";
import { createPool } from "../../src/db/pool.js";
import { readWithin } from "../../src/db/read-within.js";
import type { Database } from "../../src/db/schema.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const UNREACHED_LIMIT_MS = 600_000;
const endOwnSession = sql`select pg_terminate_backend(pg_backend_pid())`;

let t: TestDatabase;
let pool: pg.Pool;
let db: Kysely<Database>;
let losses: unknown[];

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

beforeEach(() => {
  losses = [];
  pool = createPool(t.app.url, { max: 1, connectionTimeoutMillis: 60_000 });
  pool.on("error", (err) => losses.push(err));
  db = createDb(pool);
});

afterEach(async () => {
  if (!pool.ending) await pool.end();
});

async function backendPid(): Promise<number> {
  const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
  return rows[0].pid;
}

function failureOf(query: Promise<unknown>): Promise<unknown> {
  return query.then(
    () => null,
    (err: unknown) => err,
  );
}

describe("a connection Postgres ends", () => {
  it.each([
    [
      "in a time-limited read",
      () => readWithin(db, UNREACHED_LIMIT_MS, (trx) => endOwnSession.execute(trx)),
    ],
    ["in an ordinary query", () => endOwnSession.execute(db)],
    [
      "in a query on the pool itself",
      () => pool.query("select pg_terminate_backend(pg_backend_pid())"),
    ],
    [
      "between two statements of a transaction",
      () =>
        db.transaction().execute(async (trx) => {
          const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
          const lost = once(pool, "error");
          await t.owner.pool.query("select pg_terminate_backend($1)", [rows[0].pid]);
          await lost;
          await sql`select 1`.execute(trx);
        }),
    ],
  ])("%s fails that work, is reported once and is replaced", async (_case, work) => {
    const before = await backendPid();
    expect(await failureOf(work())).toBeInstanceOf(Error);
    expect(await backendPid()).not.toBe(before);
    await pool.end();
    expect(losses).toEqual([expect.objectContaining({ code: "57P01" })]);
  });

  it("while idle is reported once and is replaced", async () => {
    const before = await backendPid();
    const lost = once(pool, "error");
    await t.owner.pool.query("select pg_terminate_backend($1)", [before]);
    await lost;
    expect(await backendPid()).not.toBe(before);
    await pool.end();
    expect(losses).toHaveLength(1);
  });

  it("does not need anyone to listen", async () => {
    const unwatched = createPool(t.app.url, { max: 1, connectionTimeoutMillis: 60_000 });
    expect(await failureOf(endOwnSession.execute(createDb(unwatched)))).toBeInstanceOf(Error);
    expect((await unwatched.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    await unwatched.end();
  });
});
