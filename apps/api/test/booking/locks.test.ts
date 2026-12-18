import { randomUUID } from "node:crypto";
import { Kysely, PostgresDialect, sql, type CompiledQuery, type Transaction } from "kysely";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";
import { Deadline } from "../../src/booking/deadline.js";
import {
  dealershipLockKey,
  identityLockKeys,
  takeDealershipLock,
  takeIdentityLocks,
} from "../../src/booking/locks.js";
import type { Database } from "../../src/db/schema.js";
import { DeadlineExpired, isBusyError } from "../../src/http/busy.js";
import { currentTimings, runWithTimings } from "../../src/http/timing-context.js";
import { metrics } from "../../src/telemetry/metrics.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

type Key = [number, number];

const GROUP = "10000000-0000-4000-8000-000000000001";
const RIVERSIDE = "20000000-0000-4000-8000-000000000001";
const LOCK_NOT_AVAILABLE = "55P03";
const QUERY_CANCELED = "57014";

let t: TestDatabase;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

afterEach(() => {
  vi.restoreAllMocks();
});

function monotonic(): () => number {
  return () => performance.now();
}

function standardDeadline(lockWaitMs = 2000): Deadline {
  return new Deadline(monotonic(), 5000, lockWaitMs);
}

function failureOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => null,
    (err: unknown) => err,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface HeldLock {
  release(): Promise<void>;
}

async function holdLock(pool: pg.Pool, [namespace, key]: Key): Promise<HeldLock> {
  const client = await pool.connect();
  await client.query("begin");
  await client.query("select pg_advisory_xact_lock($1, $2)", [namespace, key]);
  return {
    async release() {
      await client.query("commit");
      client.release();
    },
  };
}

interface AdvisoryLock {
  namespace: number;
  key: number;
  granted: boolean;
}

async function advisoryLocksOf(pid: number): Promise<AdvisoryLock[]> {
  const { rows } = await sql<{ classid: string; objid: string; granted: boolean }>`
    select classid::text as classid, objid::text as objid, granted
    from pg_locks
    where locktype = 'advisory' and objsubid = 2 and pid = ${pid}
  `.execute(t.owner.db);
  return rows.map((row) => ({
    namespace: Number(row.classid),
    key: Number(row.objid) | 0,
    granted: row.granted,
  }));
}

async function waitUntilWaiting(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const locks = await advisoryLocksOf(pid);
    if (locks.some((lock) => !lock.granted)) return;
    await sleep(10);
  }
  throw new Error("transaction never waited on an advisory lock");
}

async function backendPid(trx: Kysely<Database>): Promise<number> {
  const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
  const pid = rows.at(0)?.pid;
  if (pid === undefined) throw new Error("no backend pid");
  return pid;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function keysFor(seed: string): Key[] {
  return identityLockKeys({
    dealerGroupId: GROUP,
    email: `${seed}@example.com`,
    phone: "+442079460000",
    identifiers: [
      { type: "vin", normalised: `VIN${seed.toUpperCase()}` },
      { type: "plate", normalised: `PL${seed.toUpperCase()}` },
    ],
  });
}

function loggingDb(onQuery: (query: CompiledQuery) => void): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: t.app.pool }),
    log(event) {
      onQuery(event.query);
    },
  });
}

const lockSql = "select pg_advisory_xact_lock($1, $2)";
const setConfigSql =
  "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)";

describe("lock keys", () => {
  it("dealership lock key is stable", () => {
    const first = dealershipLockKey(RIVERSIDE);
    expect(first[0]).toBe(10);
    expect(dealershipLockKey(RIVERSIDE)).toEqual(first);
    expect(dealershipLockKey("20000000-0000-4000-8000-000000000002")).not.toEqual(first);
  });

  it("dealership lock key ignores the case of the UUID text", () => {
    expect(dealershipLockKey(RIVERSIDE.toUpperCase())).toEqual(dealershipLockKey(RIVERSIDE));
  });

  it("dealership key is the first 4 bytes of SHA-256 over the UUID text, signed", async () => {
    const ids = Array.from(
      { length: 16 },
      (_, i) => `20000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`,
    );
    const expected = await Promise.all(
      ids.map(async (id) => {
        const { rows } = await sql<{ key: number }>`
          select ('x' || encode(substr(sha256(convert_to(${id}, 'UTF8')), 1, 4), 'hex'))::bit(32)::int as key
        `.execute(t.owner.db);
        const key = rows.at(0)?.key;
        if (key === undefined) throw new Error("no key");
        return key;
      }),
    );
    expect(ids.map((id) => dealershipLockKey(id))).toEqual(expected.map((key) => [10, key]));
    expect(expected.some((key) => key < 0)).toBe(true);
    expect(expected.some((key) => key > 0)).toBe(true);
  });

  it("identity keys hash group, NUL and value the way Postgres reads them", async () => {
    const email = "ann@example.com";
    const phone = "+442079460000";
    const identifiers = [
      { type: "vin", normalised: "1HGCM82633A004352" },
      { type: "plate", normalised: "AB12CDE" },
      { type: "chassis", normalised: "KDJ1250001234" },
      { type: "other", normalised: "FLEET0042" },
    ];
    const values: Array<[number, string]> = [
      [1, email],
      [2, phone],
      ...identifiers.map((i): [number, string] => [3, `${i.type}:${i.normalised}`]),
    ];
    const expected: Key[] = [];
    for (const [namespace, value] of values) {
      const { rows } = await sql<{ key: number }>`
        select ('x' || encode(substr(sha256(
          convert_to(${GROUP}, 'UTF8') || '\\x00'::bytea || convert_to(${value}, 'UTF8')
        ), 1, 4), 'hex'))::bit(32)::int as key
      `.execute(t.owner.db);
      const key = rows.at(0)?.key;
      if (key === undefined) throw new Error("no key");
      expected.push([namespace, key]);
    }
    expected.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    expect(identityLockKeys({ dealerGroupId: GROUP, email, phone, identifiers })).toEqual(expected);
  });
});

describe("Deadline.applyTo on Postgres", () => {
  it("sets lock and statement timeouts for the transaction only", async () => {
    const deadline = new Deadline(() => 0, 5000, 2000);
    const seen = await t.app.db.connection().execute(async (conn) => {
      const inside = await conn.transaction().execute(async (trx) => {
        await deadline.applyTo(trx);
        const { rows } = await sql<{ lock: string; statement: string }>`
          select current_setting('lock_timeout') as lock,
                 current_setting('statement_timeout') as statement
        `.execute(trx);
        return rows[0];
      });
      const { rows } = await sql<{ lock: string; statement: string }>`
        select current_setting('lock_timeout') as lock,
               current_setting('statement_timeout') as statement
      `.execute(conn);
      return { inside, after: rows[0] };
    });
    expect(seen.inside).toEqual({ lock: "2s", statement: "5s" });
    expect(seen.after).toEqual({ lock: "0", statement: "0" });
  });

  it("a statement past the time left is cancelled as busy", async () => {
    const deadline = new Deadline(monotonic(), 300, 2000);
    const err = await failureOf(
      t.app.db.transaction().execute(async (trx) => {
        await deadline.applyTo(trx);
        await sql`select pg_sleep(2)`.execute(trx);
      }),
    );
    expect(err).toMatchObject({ code: QUERY_CANCELED });
    expect(isBusyError(err)).toBe(true);
  });
});

describe("lock helper signatures", () => {
  it("accept a transaction and refuse the pool", () => {
    expectTypeOf(takeIdentityLocks).parameter(0).toEqualTypeOf<Transaction<Database>>();
    expectTypeOf(takeDealershipLock).parameter(0).toEqualTypeOf<Transaction<Database>>();
    expectTypeOf<Kysely<Database>>().not.toExtend<Transaction<Database>>();
  });
});

describe("takeIdentityLocks", () => {
  it("takes every key in the given ascending order", async () => {
    const keys = keysFor(randomUUID());
    expect(keys.length).toBe(4);
    const last = keys.at(-1);
    if (last === undefined) throw new Error("no keys");
    const held = await holdLock(t.owner.pool, last);
    const pid = deferred<number>();
    const booking = t.app.db.transaction().execute(async (trx) => {
      pid.resolve(await backendPid(trx));
      await takeIdentityLocks(trx, keys, standardDeadline());
      return advisoryLocksOf(await backendPid(trx));
    });
    const bookingPid = await pid.promise;
    try {
      await waitUntilWaiting(bookingPid);
      const whileWaiting = await advisoryLocksOf(bookingPid);
      expect(whileWaiting.filter((lock) => lock.granted).map((l) => [l.namespace, l.key])).toEqual(
        expect.arrayContaining(keys.slice(0, -1)),
      );
      expect(whileWaiting.filter((lock) => lock.granted)).toHaveLength(keys.length - 1);
      expect(whileWaiting.filter((lock) => !lock.granted)).toEqual([
        { namespace: last[0], key: last[1], granted: false },
      ]);
    } finally {
      await held.release();
    }
    const finalLocks = await booking;
    expect(finalLocks.every((lock) => lock.granted)).toBe(true);
    expect(finalLocks.map((l) => [l.namespace, l.key])).toEqual(expect.arrayContaining(keys));
  });

  it("applies the deadline before each key and locks in order", async () => {
    const keys = keysFor(randomUUID());
    const queries: CompiledQuery[] = [];
    const db = loggingDb((query) => queries.push(query));
    await db.transaction().execute(async (trx) => {
      await takeIdentityLocks(trx, keys, standardDeadline());
    });
    const lockingQueries = queries.filter((q) => q.sql === lockSql || q.sql === setConfigSql);
    expect(lockingQueries.map((q) => q.sql)).toEqual(keys.flatMap(() => [setConfigSql, lockSql]));
    expect(lockingQueries.filter((q) => q.sql === lockSql).map((q) => q.parameters)).toEqual(keys);
  });

  it("stops before the next key once the deadline passes", async () => {
    const keys = keysFor(randomUUID());
    let now = 0;
    const deadline = new Deadline(() => now, 5000, 2000);
    const db = loggingDb((query) => {
      if (query.sql === lockSql) now += 10_000;
    });
    const outcome = await db.connection().execute(async (conn) =>
      conn.transaction().execute(async (trx) => {
        const err = await failureOf(takeIdentityLocks(trx, keys, deadline));
        return { err, locks: await advisoryLocksOf(await backendPid(trx)) };
      }),
    );
    expect(outcome.err).toBeInstanceOf(DeadlineExpired);
    expect(outcome.locks.map((l) => [l.namespace, l.key])).toEqual([keys[0]]);
  });

  it("a held identity lock times out as busy", async () => {
    const keys = keysFor(randomUUID());
    const first = keys.at(0);
    if (first === undefined) throw new Error("no keys");
    const held = await holdLock(t.owner.pool, first);
    try {
      const started = performance.now();
      const err = await failureOf(
        t.app.db.transaction().execute(async (trx) => {
          await takeIdentityLocks(trx, keys, standardDeadline(200));
        }),
      );
      expect(err).toMatchObject({ code: LOCK_NOT_AVAILABLE });
      expect(isBusyError(err)).toBe(true);
      expect(performance.now() - started).toBeLessThan(1500);
    } finally {
      await held.release();
    }
  });

  it("records the wait into the request timing and lock=identity", async () => {
    const record = vi.spyOn(metrics.lockWaitSeconds, "record");
    const keys = keysFor(randomUUID());
    const first = keys.at(0);
    if (first === undefined) throw new Error("no keys");
    const held = await holdLock(t.owner.pool, first);
    const pid = deferred<number>();
    const timings = runWithTimings(async () => {
      await t.app.db.transaction().execute(async (trx) => {
        pid.resolve(await backendPid(trx));
        await takeIdentityLocks(trx, keys, standardDeadline());
      });
      return currentTimings();
    });
    try {
      await waitUntilWaiting(await pid.promise);
      await sleep(250);
    } finally {
      await held.release();
    }
    const { lockMs } = await timings;
    expect(lockMs).toBeGreaterThanOrEqual(200);
    expect(record).toHaveBeenCalledTimes(keys.length);
    for (const call of record.mock.calls) {
      expect(call[1]).toEqual({ lock: "identity" });
    }
    const seconds = record.mock.calls.map((call) => call[0]);
    expect(seconds.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(0.2);
  });

  it("records the wait of a lock that timed out", async () => {
    const record = vi.spyOn(metrics.lockWaitSeconds, "record");
    const keys = keysFor(randomUUID());
    const first = keys.at(0);
    if (first === undefined) throw new Error("no keys");
    const held = await holdLock(t.owner.pool, first);
    try {
      const timings = await runWithTimings(async () => {
        await failureOf(
          t.app.db.transaction().execute(async (trx) => {
            await takeIdentityLocks(trx, keys, standardDeadline(200));
          }),
        );
        return currentTimings();
      });
      expect(timings.lockMs).toBeGreaterThanOrEqual(150);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]?.[1]).toEqual({ lock: "identity" });
    } finally {
      await held.release();
    }
  });
});

describe("takeDealershipLock", () => {
  it("holds (10, key) until the transaction ends", async () => {
    const key = dealershipLockKey(RIVERSIDE);
    const record = vi.spyOn(metrics.lockWaitSeconds, "record");
    const locks = await t.app.db.transaction().execute(async (trx) => {
      await takeDealershipLock(trx, RIVERSIDE, standardDeadline());
      return advisoryLocksOf(await backendPid(trx));
    });
    expect(locks).toEqual([{ namespace: 10, key: key[1], granted: true }]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.[1]).toEqual({ lock: "dealership" });
    const free = await t.owner.db.transaction().execute(async (trx) => {
      const { rows } = await sql<{ free: boolean }>`
        select pg_try_advisory_xact_lock(${key[0]}, ${key[1]}) as free
      `.execute(trx);
      return rows.at(0)?.free;
    });
    expect(free).toBe(true);
  });

  it("a held dealership lock times out as busy and records its wait", async () => {
    const record = vi.spyOn(metrics.lockWaitSeconds, "record");
    const held = await holdLock(t.owner.pool, dealershipLockKey(RIVERSIDE));
    try {
      const timings = await runWithTimings(async () => {
        const err = await failureOf(
          t.app.db.transaction().execute(async (trx) => {
            await takeDealershipLock(trx, RIVERSIDE, standardDeadline(200));
          }),
        );
        expect(err).toMatchObject({ code: LOCK_NOT_AVAILABLE });
        expect(isBusyError(err)).toBe(true);
        return currentTimings();
      });
      expect(timings.lockMs).toBeGreaterThanOrEqual(150);
      expect(record.mock.calls.map((call) => call[1])).toEqual([{ lock: "dealership" }]);
    } finally {
      await held.release();
    }
  });

  it("refuses without querying once the deadline has passed", async () => {
    let now = 0;
    const deadline = new Deadline(() => now, 5000, 2000);
    now = 5000;
    const err = await failureOf(
      t.app.db.transaction().execute(async (trx) => {
        await takeDealershipLock(trx, RIVERSIDE, deadline);
      }),
    );
    expect(err).toBeInstanceOf(DeadlineExpired);
  });
});
