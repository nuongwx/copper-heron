import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { CreateAppointmentRequest } from "@app/contract";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  QueryNode,
  RawNode,
  SelectQueryNode,
  TableNode,
  sql,
  type KyselyPlugin,
  type OperationNode,
} from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { findAlternatives } from "../../src/booking/alternatives.js";
import { book, type BookResult } from "../../src/booking/book.js";
import { Deadline } from "../../src/booking/deadline.js";
import { loadConfig, type Config } from "../../src/config.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
import { HILLTOP_ID, RILEY_ID, RIVERSIDE_ID, SEED_IDS } from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { testClock } from "../../src/time/clock.js";
import { freezeMonotonicClock } from "../support/frozen-clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2027-01-13T07:00:00Z";
const WEDNESDAY = "2027-01-13";

const ids = SEED_IDS;

const PATIENT_MS = 30_000;
const TIME_LEFT_MS = 300;

interface Alternative {
  localStart: string;
  capacity: number;
}

interface Problem {
  code: string;
  status: number;
  reason?: string;
  alternatives?: Alternative[];
}

const riley: StaffMember = {
  id: RILEY_ID,
  dealerGroupId: ids.dealerGroups.northfield,
  displayName: "Riley",
  dealershipIds: [RIVERSIDE_ID, HILLTOP_ID],
};

let vinCounter = 0;

function newVin(): string {
  vinCounter += 1;
  return `WVWZZZ1KZ${String(vinCounter).padStart(8, "0")}`;
}

function request(overrides: Record<string, unknown> = {}, vin: string = newVin()) {
  return {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId: ids.serviceTypes.alignment,
    localStart: `${WEDNESDAY}T10:00`,
    vehicle: { identifiers: [{ type: "vin", value: vin }] },
    contact: { name: "Robin Vale", email: "robin.vale@example.test" },
    ...overrides,
  };
}

function configWith(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    DEV_STAND_IN_AUTH: "true",
    ...overrides,
  });
}

let t: TestDatabase;
let app: FastifyInstance;
let clock: ReturnType<typeof testClock>;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

beforeEach(async () => {
  await resetDatabase(t.owner.db);
  await seed(t.owner.db, Temporal.Instant.from(NOW));
  clock = testClock(NOW);
  app = await buildApp({
    config: configWith(),
    db: t.app.db,
    clock,
    random: () => 0.1,
    staffDirectory: createStaffDirectory(t.app.db),
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
});

afterEach(async () => {
  await app.close();
});

function post(body: unknown, key: string = randomUUID()): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: "/api/appointments",
    headers: { "x-dev-staff-id": RILEY_ID, "idempotency-key": key },
    payload: body as object,
  });
}

function localStarts(problem: Problem): string[] {
  return (problem.alternatives ?? []).map((alternative) => alternative.localStart);
}

function readsOpeningHours(node: OperationNode): boolean {
  if (!SelectQueryNode.is(node)) return false;
  const from = node.from?.froms[0];
  return from !== undefined && TableNode.is(from) && from.table.identifier.name === "opening_hours";
}

function onOpeningHoursRead(stall: (read: number) => boolean): KyselyPlugin {
  let reads = 0;
  return {
    transformQuery(args) {
      const node = args.node;
      if (!readsOpeningHours(node) || !SelectQueryNode.is(node)) return node;
      reads += 1;
      if (!stall(reads)) return node;
      return QueryNode.cloneWithWhere(node, RawNode.createWithSql("pg_sleep(10) is not null"));
    },
    transformResult: (args) => Promise.resolve(args.result),
  };
}

describe("alternatives on refusal", () => {
  it("refusal lists alternatives when asked", async () => {
    expect((await post(request())).statusCode).toBe(201);
    const key = randomUUID();
    const body = request({ alternatives: { count: 3, withinDays: 1 } });
    const res = await post(body, key);
    expect(res.statusCode).toBe(409);
    const problem = res.json<Problem>();
    expect(problem).toMatchObject({ code: "SLOT_UNAVAILABLE", reason: "no_bay" });
    expect(problem.alternatives).toEqual([
      { localStart: `${WEDNESDAY}T09:00`, capacity: 1 },
      { localStart: `${WEDNESDAY}T11:00`, capacity: 1 },
      { localStart: `${WEDNESDAY}T08:45`, capacity: 1 },
    ]);
    const replay = await post(body, key);
    expect(replay.statusCode).toBe(409);
    expect(replay.body).toBe(res.body);
  });

  it("refusal without the option lists none", async () => {
    expect((await post(request())).statusCode).toBe(201);
    const res = await post(request());
    expect(res.statusCode).toBe(409);
    expect(res.json<Problem>()).not.toHaveProperty("alternatives");
  });

  it("alternatives never pass the horizon", async () => {
    clock.set("2027-01-15T07:00:00Z");
    const dayFiftyNine = "2027-03-15";
    const daySixty = "2027-03-16";
    await t.owner.db
      .insertInto("blocked_time")
      .values({
        dealership_id: RIVERSIDE_ID,
        kind: "bay_outage",
        bay_id: ids.bays.riversideAlignment1,
        starts_at: `${dayFiftyNine}T00:00:00Z`,
        ends_at: `${daySixty}T15:00:00Z`,
      })
      .execute();
    const res = await post(
      request({
        localStart: `${dayFiftyNine}T10:00`,
        alternatives: { count: 10, withinDays: 7 },
      }),
    );
    expect(res.statusCode).toBe(409);
    const problem = res.json<Problem>();
    expect(problem.reason).toBe("no_bay");
    expect(localStarts(problem)).toEqual([
      `${daySixty}T15:00`,
      `${daySixty}T15:15`,
      `${daySixty}T15:30`,
    ]);
  });

  it("alternatives after vehicle_busy skip the car's busy time", async () => {
    const vin = newVin();
    const oil = { serviceTypeId: ids.serviceTypes.oil };
    expect(
      (await post(request({ ...oil, localStart: `${WEDNESDAY}T10:00` }, vin))).statusCode,
    ).toBe(201);
    const res = await post(
      request(
        {
          ...oil,
          dealershipId: HILLTOP_ID,
          localStart: `${WEDNESDAY}T10:30`,
          alternatives: { count: 10, withinDays: 0 },
        },
        vin,
      ),
    );
    expect(res.statusCode).toBe(409);
    const problem = res.json<Problem>();
    expect(problem.reason).toBe("vehicle_busy");
    const busyFrom = Temporal.PlainDateTime.from(`${WEDNESDAY}T10:00`);
    const busyTo = Temporal.PlainDateTime.from(`${WEDNESDAY}T10:45`);
    const starts = localStarts(problem);
    expect(starts).toHaveLength(10);
    for (const start of starts) {
      const from = Temporal.PlainDateTime.from(start);
      const to = from.add({ minutes: 45 });
      const overlaps =
        Temporal.PlainDateTime.compare(from, busyTo) < 0 &&
        Temporal.PlainDateTime.compare(to, busyFrom) > 0;
      expect(overlaps, start).toBe(false);
    }
    expect(starts).toEqual(
      [
        "10:45",
        "11:00",
        "11:15",
        "11:30",
        "09:15",
        "11:45",
        "09:00",
        "12:00",
        "08:45",
        "12:15",
      ].map((time) => `${WEDNESDAY}T${time}`),
    );
  });

  it.each([
    ["with time left", TIME_LEFT_MS],
    ["at the end of the time budget", 0],
  ])("a search cut off %s still answers the refusal with what was found", async (_when, leftMs) => {
    clock.set(`${WEDNESDAY}T14:00:00Z`);
    const config = configWith({
      BOOKING_DEADLINE_MS: String(PATIENT_MS),
      LOCK_WAIT_MS: String(PATIENT_MS),
    });
    const command = (overrides: Record<string, unknown>) => ({
      staff: riley,
      idempotencyKey: randomUUID(),
      requestId: randomUUID(),
      request: request({
        localStart: `${WEDNESDAY}T15:00`,
        ...overrides,
      }) as CreateAppointmentRequest,
    });
    const first = await book({ db: t.app.db, clock, config, random: () => 0.1 }, command({}));
    expect(first.status).toBe(201);
    const monotonic = freezeMonotonicClock();
    let sleeps = 0;
    const stallSecondSearchDay = onOpeningHoursRead((read) => {
      if (read === 3) monotonic.set(PATIENT_MS - TIME_LEFT_MS);
      if (read !== 4) return false;
      monotonic.set(PATIENT_MS - leftMs);
      sleeps += 1;
      return true;
    });
    const refused = command({ alternatives: { count: 10, withinDays: 1 } });
    let result: BookResult;
    try {
      result = await book(
        { db: t.app.db.withPlugin(stallSecondSearchDay), clock, config, random: () => 0.1 },
        refused,
      );
    } finally {
      monotonic.restore();
    }
    expect(sleeps).toBe(1);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      code: "SLOT_UNAVAILABLE",
      reason: "no_bay",
      alternatives: [{ localStart: `${WEDNESDAY}T14:00`, capacity: 1 }],
    });
    const stored = await t.owner.db
      .selectFrom("idempotency_key")
      .select(["response_status", sql<string>`response_body::text`.as("body")])
      .where("key", "=", refused.idempotencyKey)
      .executeTakeFirstOrThrow();
    expect(stored.response_status).toBe(409);
    expect(JSON.parse(stored.body)).toEqual(result.body);
    const replay = await book({ db: t.app.db, clock, config, random: () => 0.1 }, refused);
    expect(replay).toMatchObject({ status: 409, replayed: true });
    expect(JSON.stringify(replay.body)).toBe(JSON.stringify(result.body));
  });
});

describe("findAlternatives", () => {
  it("stops before a day when under 250 ms remain", async () => {
    let elapsedMs = 0;
    const deadline = new Deadline(() => elapsedMs, 5000, 2000);
    const jumpOnFirstDay = onOpeningHoursRead(() => {
      elapsedMs = 4800;
      return false;
    });
    const found = await findAlternatives(t.app.db.withPlugin(jumpOnFirstDay), {
      dealershipId: RIVERSIDE_ID,
      serviceTypeId: ids.serviceTypes.alignment,
      requested: Temporal.PlainDateTime.from(`${WEDNESDAY}T15:00`),
      count: 10,
      withinDays: 3,
      window: {
        earliest: Temporal.Instant.from(`${WEDNESDAY}T14:00:00Z`),
        lastDate: Temporal.PlainDate.from(WEDNESDAY).add({ days: 60 }),
      },
      vehicleId: null,
      deadline,
    });
    expect(found.map((alternative) => alternative.localStart)).toEqual(
      ["14:45", "15:15", "14:30", "15:30", "14:15", "14:00"].map((time) => `${WEDNESDAY}T${time}`),
    );
  });
});
