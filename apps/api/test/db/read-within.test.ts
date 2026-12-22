import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/kysely.js";
import { createPool } from "../../src/db/pool.js";
import { readWithin } from "../../src/db/read-within.js";
import type { Database } from "../../src/db/schema.js";
import { DeadlineExpired, isBusyError } from "../../src/http/busy.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;
let oneConnection: Kysely<Database>;

beforeAll(async () => {
  t = await startTestDatabase();
  oneConnection = createDb(createPool(t.app.url, { max: 1, connectionTimeoutMillis: 60_000 }));
});

afterAll(async () => {
  await oneConnection.destroy();
  await stopTestDatabase(t);
});

function clockAt(...readings: number[]): () => number {
  let last = 0;
  return () => {
    last = readings.shift() ?? last;
    return last;
  };
}

async function connectionState(
  db: Kysely<Database>,
): Promise<{ pid: number; limit: string; readOnly: string }> {
  const { rows } = await sql<{ pid: number; limit: string; readOnly: string }>`
    select pg_backend_pid() as pid, current_setting('statement_timeout') as "limit",
      current_setting('transaction_read_only') as "readOnly"
  `.execute(db);
  return rows[0];
}

describe("a read with a time limit", () => {
  it("limits its statements and leaves nothing on the connection afterwards", async () => {
    const inside = await readWithin(oneConnection, 5000, connectionState, clockAt(0));
    expect(inside).toMatchObject({ limit: "5s", readOnly: "on" });
    expect(await connectionState(oneConnection)).toEqual({
      pid: inside.pid,
      limit: "0",
      readOnly: "off",
    });
  });

  it("cancels a statement past the limit and leaves nothing on the connection", async () => {
    const before = await connectionState(oneConnection);
    const failure: unknown = await readWithin(
      oneConnection,
      50,
      (trx) => sql`select pg_sleep(600)`.execute(trx),
      clockAt(0),
    ).catch((err: unknown) => err);
    expect(failure).toMatchObject({ code: "57014" });
    expect(isBusyError(failure)).toBe(true);
    expect(await connectionState(oneConnection)).toEqual(before);
  });

  it("counts the time spent waiting for a connection", async () => {
    let now = 100;
    const reading = await oneConnection.connection().execute(() => {
      const queued = readWithin(oneConnection, 5000, connectionState, () => now);
      now = 3100;
      return Promise.resolve({ queued });
    });
    expect((await reading.queued).limit).toBe("2s");
  });

  it("gives a later statement only the time that is left", async () => {
    const limits = await readWithin(
      oneConnection,
      5000,
      async (trx, renewLimit) => {
        const first = await connectionState(trx);
        await renewLimit();
        return [first.limit, (await connectionState(trx)).limit];
      },
      clockAt(0, 1000, 4000),
    );
    expect(limits).toEqual(["4s", "1s"]);
  });

  it.each([
    ["the wait used the whole limit", 5000, 5000],
    ["the wait outlasted the limit", 5000, 9000],
    ["less than a millisecond is left", 5000, 4999.5],
    ["the limit is zero", 0, 0],
    ["the limit is not a number", Number.NaN, 0],
  ])("never runs unlimited: %s", async (_case, limitMs, connectedAt) => {
    let reads = 0;
    const failure: unknown = await readWithin(
      oneConnection,
      limitMs,
      () => {
        reads += 1;
        return Promise.resolve();
      },
      clockAt(0, connectedAt),
    ).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(DeadlineExpired);
    expect(isBusyError(failure)).toBe(true);
    expect(reads).toBe(0);
  });
});
