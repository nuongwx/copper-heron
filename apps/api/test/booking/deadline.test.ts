import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from "kysely";
import { describe, expect, it } from "vitest";
import { Deadline } from "../../src/booking/deadline.js";
import { DeadlineExpired, isBusyError } from "../../src/http/busy.js";
import type { Database } from "../../src/db/schema.js";

function manualClock(start = 1000): { clock: () => number; advance: (ms: number) => void } {
  let now = start;
  return {
    clock: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

function recordingDb(): { db: Kysely<Database>; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (introspected) => new PostgresIntrospector(introspected),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log(event) {
      queries.push(event.query);
    },
  });
  return { db, queries };
}

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => null,
    (err: unknown) => err,
  );
}

describe("Deadline", () => {
  it("lock timeout is the smaller of lock wait and time left", () => {
    const { clock, advance } = manualClock();
    const deadline = new Deadline(clock, 5000, 2000);
    expect(deadline.lockTimeoutMs()).toBe(2000);
    advance(4000);
    expect(deadline.remainingMs()).toBe(1000);
    expect(deadline.lockTimeoutMs()).toBe(1000);
  });

  it("expired after total", () => {
    const { clock, advance } = manualClock();
    const deadline = new Deadline(clock, 5000, 2000);
    advance(4999);
    expect(deadline.expired()).toBe(false);
    advance(2);
    expect(deadline.expired()).toBe(true);
  });

  it("counts from construction, not from the clock's zero", () => {
    const { clock, advance } = manualClock(987_654);
    const deadline = new Deadline(clock, 5000, 2000);
    expect(deadline.remainingMs()).toBe(5000);
    advance(1500);
    expect(deadline.remainingMs()).toBe(3500);
  });

  it.each([0.4, -1])("applyTo refuses with under 1 ms left (%s ms)", async (left) => {
    const { clock, advance } = manualClock();
    const deadline = new Deadline(clock, 5000, 2000);
    advance(5000 - left);
    const { db, queries } = recordingDb();
    const err = await failureOf(deadline.applyTo(db));
    expect(err).toBeInstanceOf(DeadlineExpired);
    expect(isBusyError(err)).toBe(true);
    expect(queries).toEqual([]);
  });

  it("applyTo sets transaction-local lock and statement timeouts in whole milliseconds", async () => {
    const { clock, advance } = manualClock();
    const deadline = new Deadline(clock, 5000, 2000);
    advance(2499.3);
    const { db, queries } = recordingDb();
    await deadline.applyTo(db);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toBe(
      "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
    );
    expect(queries[0]?.parameters).toEqual(["2000", "2500"]);
  });

  it("applyTo never sends 0, which Postgres reads as no limit", async () => {
    const { clock, advance } = manualClock();
    const deadline = new Deadline(clock, 5000, 2000);
    advance(5000 - 1.5);
    const { db, queries } = recordingDb();
    await deadline.applyTo(db);
    expect(queries[0]?.parameters).toEqual(["1", "1"]);
  });

  it("lock timeout follows the time left once it drops below the lock wait", async () => {
    const { clock, advance } = manualClock();
    const deadline = new Deadline(clock, 5000, 2000);
    advance(3800.9);
    const { db, queries } = recordingDb();
    await deadline.applyTo(db);
    expect(queries[0]?.parameters).toEqual(["1199", "1199"]);
  });
});
