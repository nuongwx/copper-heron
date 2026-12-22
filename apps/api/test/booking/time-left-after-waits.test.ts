import { randomUUID } from "node:crypto";
import type { CreateAppointmentRequest } from "@app/contract";
import { Kysely, PostgresDialect, type CompiledQuery } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { book, type BookResult } from "../../src/booking/book.js";
import { cancel } from "../../src/booking/cancel.js";
import { loadConfig } from "../../src/config.js";
import type { Database } from "../../src/db/schema.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
import { HILLTOP_ID, RILEY_ID, RIVERSIDE_ID, SEED_IDS } from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { testClock } from "../../src/time/clock.js";
import { freezeMonotonicClock, type FrozenMonotonicClock } from "../support/frozen-clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2027-01-13T07:00:00Z";
const WEDNESDAY = "2027-01-13";
const LIMIT_MS = 5000;
const EACH_WAIT_MS = 400;
const VIN = "WVWZZZ1KZ00000001";

const riley: StaffMember = {
  id: RILEY_ID,
  dealerGroupId: SEED_IDS.dealerGroups.northfield,
  displayName: "Riley",
  dealershipIds: [RIVERSIDE_ID, HILLTOP_ID],
};

const waits: Array<[name: string, pattern: RegExp]> = [
  ["key", /^insert into "idempotency_key"/],
  ["advisory", /^select pg_advisory_xact_lock/],
  ["vehicle", /for no key update$/],
  ["placement", /^insert into "appointment" /],
  ["cancel", /^update "appointment" /],
];

const needsNoTime = /^(start transaction|commit|rollback|savepoint|select set_config)/;

interface Observed {
  waited: string[];
  overrunning: string[];
}

let t: TestDatabase;
let monotonic: FrozenMonotonicClock;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

beforeEach(async () => {
  await resetDatabase(t.owner.db);
  await seed(t.owner.db, Temporal.Instant.from(NOW));
  monotonic = freezeMonotonicClock();
});

afterEach(() => {
  monotonic.restore();
});

function statementTimeoutIn(query: CompiledQuery): number | null {
  if (!query.sql.includes("set_config('statement_timeout'")) return null;
  return Number(query.parameters.at(-1));
}

function observingDb(observed: Observed): Kysely<Database> {
  let elapsedMs = 0;
  let allowedMs = Number.POSITIVE_INFINITY;
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: t.app.pool }),
    log({ query }) {
      const set = statementTimeoutIn(query);
      if (set !== null) allowedMs = set;
      if (query.sql.startsWith("rollback to")) allowedMs = Number.POSITIVE_INFINITY;
      const afterWait = observed.waited.length > 0;
      if (afterWait && !needsNoTime.test(query.sql) && allowedMs > LIMIT_MS - elapsedMs) {
        observed.overrunning.push(`after ${observed.waited.join(", ")}: ${query.sql.slice(0, 60)}`);
      }
      const wait = waits.find(([, pattern]) => pattern.test(query.sql));
      if (wait === undefined) return;
      observed.waited.push(wait[0]);
      elapsedMs += EACH_WAIT_MS;
      monotonic.set(elapsedMs);
    },
  });
}

function depsOn(db: Kysely<Database>) {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    BOOKING_DEADLINE_MS: String(LIMIT_MS),
  });
  return { db, clock: testClock(NOW), config, random: () => 0.1 };
}

function requestFor(overrides: Partial<CreateAppointmentRequest> = {}): CreateAppointmentRequest {
  return {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId: SEED_IDS.serviceTypes.alignment,
    localStart: `${WEDNESDAY}T10:00`,
    vehicle: { identifiers: [{ type: "vin", value: VIN }] },
    contact: { name: "Wait Case", email: "wait.case@example.test", phone: "020 7946 0456" },
    ...overrides,
  };
}

function bookOn(
  db: Kysely<Database>,
  request: CreateAppointmentRequest,
  key: string = randomUUID(),
): Promise<BookResult> {
  return book(depsOn(db), { staff: riley, idempotencyKey: key, requestId: "waits", request });
}

function cancelOn(db: Kysely<Database>, appointmentId: string) {
  return cancel(depsOn(db), { staff: riley, appointmentId, reason: "Waits", requestId: "waits" });
}

async function bookedId(): Promise<string> {
  const result = await bookOn(t.app.db, requestFor());
  if (result.status !== 201) throw new Error(`expected 201, got ${String(result.status)}`);
  return result.body.id;
}

describe("time left for a statement that follows a wait", () => {
  let observed: Observed;

  beforeEach(() => {
    observed = { waited: [], overrunning: [] };
  });

  it("is renewed through a booking for a known car", async () => {
    await bookedId();
    const later = requestFor({ localStart: `${WEDNESDAY}T14:00` });
    expect((await bookOn(observingDb(observed), later)).status).toBe(201);
    expect(observed.waited).toEqual([
      "key",
      "advisory",
      "advisory",
      "advisory",
      "vehicle",
      "advisory",
      "placement",
    ]);
    expect(observed.overrunning).toEqual([]);
  });

  it("is renewed when the car is busy", async () => {
    await bookedId();
    const elsewhere = requestFor({
      dealershipId: HILLTOP_ID,
      serviceTypeId: SEED_IDS.serviceTypes.oil,
      localStart: `${WEDNESDAY}T10:30`,
      alternatives: { count: 3, withinDays: 1 },
    });
    expect((await bookOn(observingDb(observed), elsewhere)).status).toBe(409);
    expect(observed.waited).toEqual(["key", "advisory", "advisory", "advisory", "vehicle"]);
    expect(observed.overrunning).toEqual([]);
  });

  it("is renewed when no bay is free for a new car", async () => {
    await bookedId();
    const taken = requestFor({
      vehicle: { identifiers: [{ type: "vin", value: "WVWZZZ1KZ00000002" }] },
    });
    expect((await bookOn(observingDb(observed), taken)).status).toBe(409);
    expect(observed.waited).toEqual(["key", "advisory", "advisory", "advisory", "advisory"]);
    expect(observed.overrunning).toEqual([]);
  });

  it.each([
    ["booking", 201, {}],
    ["refusal", 422, { localStart: "2027-01-17T10:00" }],
  ])("is renewed for a replayed %s", async (_name, status, overrides) => {
    const key = randomUUID();
    const request = requestFor(overrides);
    expect((await bookOn(t.app.db, request, key)).status).toBe(status);
    const replay = await bookOn(observingDb(observed), request, key);
    expect(replay).toMatchObject({ status, replayed: true });
    expect(observed.waited).toEqual(["key"]);
    expect(observed.overrunning).toEqual([]);
  });

  it("is renewed through a cancel", async () => {
    const id = await bookedId();
    expect((await cancelOn(observingDb(observed), id)).status).toBe(200);
    expect(observed.waited).toEqual(["cancel"]);
    expect(observed.overrunning).toEqual([]);
  });

  it("is renewed when another cancel won", async () => {
    const id = await bookedId();
    expect((await cancelOn(t.app.db, id)).status).toBe(200);
    expect((await cancelOn(observingDb(observed), id)).status).toBe(200);
    expect(observed.waited).toEqual(["cancel"]);
    expect(observed.overrunning).toEqual([]);
  });
});
