import { randomUUID } from "node:crypto";
import { CreateAppointmentRequest, SlotUnavailableProblem } from "@app/contract";
import { Writable } from "node:stream";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  InsertQueryNode,
  Kysely,
  PostgresDialect,
  sql,
  type CompiledQuery,
  type KyselyPlugin,
} from "kysely";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { book } from "../../src/booking/book.js";
import { dealershipLockKey, identityLockKeys } from "../../src/booking/locks.js";
import { loadConfig, type Config } from "../../src/config.js";
import { createDb } from "../../src/db/kysely.js";
import { createPool } from "../../src/db/pool.js";
import type { Database } from "../../src/db/schema.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
import { HILLTOP_ID, RILEY_ID, RIVERSIDE_ID, SAM_ID, SEED_IDS } from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { testClock } from "../../src/time/clock.js";
import { countDeadlockRetries, type DeadlockRetries } from "../support/deadlock-retries.js";
import { freezeMonotonicClock } from "../support/frozen-clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2027-01-13T07:00:00Z";
const WEDNESDAY = "2027-01-13";
const THURSDAY = "2027-01-14";
const HILLTOP_CLOSED_FRIDAY = "2027-01-15";
const SATURDAY = "2027-01-16";
const SUNDAY = "2027-01-17";
const LONDON_GAP = "2027-03-28T01:30";

const ids = SEED_IDS;
const NORTHFIELD = ids.dealerGroups.northfield;

const PATIENT_MS = 30_000;
const SHORT_LOCK_WAIT_MS = 300;
const TIME_LEFT_MS = 300;
const GIVE_UP_MS = 10_000;
const HELD_LOCK_TEST_TIMEOUT_MS = 20_000;
const PATIENT = { BOOKING_DEADLINE_MS: String(PATIENT_MS), LOCK_WAIT_MS: String(PATIENT_MS) };
const SHORT_LOCK_WAIT = {
  BOOKING_DEADLINE_MS: String(PATIENT_MS),
  LOCK_WAIT_MS: String(SHORT_LOCK_WAIT_MS),
};

const contact = {
  name: "Jordan Quill",
  email: "Jordan.Quill@Example.test",
  phone: "020 7946 0123",
};
const contactValues = [contact.name, contact.email, "jordan.quill@example.test", "2079460123"];

interface Problem {
  code: string;
  status: number;
  detail: string;
  requestId: string;
  reason?: string;
  alternatives?: unknown;
  errors?: Array<{ path: string; message: string }>;
}

interface AppointmentBody {
  id: string;
  dealershipId: string;
  vehicleId: string;
  bay: { id: string; name: string };
  technician: { id: string; displayName: string };
  localStart: string;
  localEnd: string;
  timeZone: string;
  startsAt: string;
  endsAt: string;
  status: string;
  contact: { name: string; email: string | null; phone: string | null };
}

let vinCounter = 0;

function newVin(): string {
  vinCounter += 1;
  return `WVWZZZ1KZ${String(vinCounter).padStart(8, "0")}`;
}

function request(overrides: Record<string, unknown> = {}, vins: string[] = [newVin()]) {
  return {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId: ids.serviceTypes.oil,
    localStart: `${WEDNESDAY}T10:00`,
    vehicle: { identifiers: vins.map((value) => ({ type: "vin", value })) },
    contact,
    ...overrides,
  };
}

function silentLog() {
  return new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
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
const extraApps: FastifyInstance[] = [];

async function makeApp(
  overrides: Record<string, string> = {},
  db = t.app.db,
): Promise<FastifyInstance> {
  const made = await buildApp({
    config: configWith(overrides),
    db,
    clock,
    random: () => 0.1,
    staffDirectory: createStaffDirectory(t.app.db),
    logStream: silentLog(),
  });
  extraApps.push(made);
  return made;
}

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

beforeEach(async () => {
  await resetDatabase(t.owner.db);
  await seed(t.owner.db, Temporal.Instant.from(NOW));
  clock = testClock(NOW);
  app = await makeApp();
});

afterEach(async () => {
  await Promise.all(extraApps.splice(0).map((a) => a.close()));
});

function post(
  body: unknown,
  key: string | null = randomUUID(),
  staffId: string = RILEY_ID,
  target: FastifyInstance = app,
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { "x-dev-staff-id": staffId };
  if (key !== null) headers["idempotency-key"] = key;
  return target.inject({
    method: "POST",
    url: "/api/appointments",
    headers,
    payload: body as object,
  });
}

async function appointmentCount(): Promise<number> {
  const row = await t.owner.db
    .selectFrom("appointment")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function keyRow(key: string) {
  return t.owner.db
    .selectFrom("idempotency_key")
    .select(["response_status", sql<string>`response_body::text`.as("body")])
    .where("key", "=", key)
    .executeTakeFirst();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface HeldLock {
  client: pg.PoolClient;
  release(): Promise<void>;
}

async function holdAdvisoryLock([namespace, key]: [number, number]): Promise<HeldLock> {
  const client = await t.owner.pool.connect();
  await client.query("begin");
  await client.query("select pg_advisory_xact_lock($1, $2)", [namespace, key]);
  let released = false;
  return {
    client,
    async release() {
      if (released) return;
      released = true;
      await client.query("commit");
      client.release();
    },
  };
}

async function waitUntilAdvisoryWait(key: number): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const { rows } = await sql<{ objid: string }>`
      select objid::text as objid from pg_locks
      where locktype = 'advisory' and objsubid = 2 and not granted
    `.execute(t.owner.db);
    if (rows.some((row) => (Number(row.objid) | 0) === key)) return;
    await sleep(10);
  }
  throw new Error("booking never waited on the advisory lock");
}

async function waitingLockTypes(): Promise<string[]> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const { rows } = await sql<{ locktype: string }>`
      select locktype from pg_locks where not granted
    `.execute(t.owner.db);
    if (rows.length > 0) return rows.map((row) => row.locktype);
    await sleep(10);
  }
  return [];
}

describe("POST /api/appointments", () => {
  it("books alignment and pins Ana and Alignment 1", async () => {
    const res = await post(
      request({ serviceTypeId: ids.serviceTypes.alignment, localStart: `${WEDNESDAY}T10:00` }),
    );
    expect(res.statusCode).toBe(201);
    const body = res.json<AppointmentBody>();
    expect(body.technician.displayName).toBe("Ana");
    expect(body.bay.name).toBe("Alignment 1");
    expect(body.localStart).toBe(`${WEDNESDAY}T10:00`);
    expect(body.localEnd).toBe(`${WEDNESDAY}T11:00`);
    expect(body.timeZone).toBe("Europe/London");
    expect(body.startsAt).toBe(`${WEDNESDAY}T10:00:00Z`);
    expect(body.status).toBe("confirmed");
    expect(body.contact).toEqual(contact);
    expect(res.headers.location).toBe(`/api/appointments/${body.id}`);
    expect(res.headers["idempotency-replayed"]).toBeUndefined();
  });

  it("second alignment at the same time is refused with reason", async () => {
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    expect((await post(request(alignment))).statusCode).toBe(201);
    const res = await post(request(alignment));
    expect(res.statusCode).toBe(409);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    const problem = res.json<Problem>();
    expect(problem.code).toBe("SLOT_UNAVAILABLE");
    expect(problem.reason).toBe("no_bay");
    expect(await appointmentCount()).toBe(1);
  });

  it("refused booking leaves no customer, vehicle or audit rows of its own", async () => {
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    expect((await post(request(alignment))).statusCode).toBe(201);
    const before = await Promise.all(
      (["customer", "vehicle", "vehicle_identifier", "audit_entry"] as const).map((table) =>
        t.owner.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .execute(),
      ),
    );
    const res = await post(
      request({ ...alignment, contact: { name: "Other Person", email: "other@example.test" } }),
    );
    expect(res.statusCode).toBe(409);
    const after = await Promise.all(
      (["customer", "vehicle", "vehicle_identifier", "audit_entry"] as const).map((table) =>
        t.owner.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .execute(),
      ),
    );
    expect(after).toEqual(before);
  });

  it("same car cannot be in two places", async () => {
    const vin = newVin();
    const first = await post(request({ localStart: `${WEDNESDAY}T10:00` }, [vin]));
    expect(first.statusCode).toBe(201);
    const res = await post(
      request({ dealershipId: HILLTOP_ID, localStart: `${WEDNESDAY}T10:30` }, [vin]),
    );
    expect(res.statusCode).toBe(409);
    expect(res.json<Problem>()).toMatchObject({ code: "SLOT_UNAVAILABLE", reason: "vehicle_busy" });
  });

  it("replay returns the stored answer", async () => {
    const key = randomUUID();
    const body = request();
    const first = await post(body, key);
    const second = await post(body, key);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect(second.headers["idempotency-replayed"]).toBe("true");
    expect(second.headers.location).toBe(first.headers.location);
    expect(await appointmentCount()).toBe(1);
  });

  it("replayed refusal stays a refusal", async () => {
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    expect((await post(request(alignment))).statusCode).toBe(201);
    const key = randomUUID();
    const body = request(alignment);
    const first = await post(body, key);
    const second = await post(body, key);
    expect(first.statusCode).toBe(409);
    expect(second.statusCode).toBe(409);
    expect(second.body).toBe(first.body);
    expect(second.json<Problem>().requestId).toBe(first.headers["x-request-id"]);
    expect(second.headers["x-request-id"]).not.toBe(first.headers["x-request-id"]);
    expect(second.headers["idempotency-replayed"]).toBe("true");
    expect(first.headers["idempotency-replayed"]).toBeUndefined();
  });

  it("lost answer replays after the minute passes", async () => {
    clock.set("2027-01-13T10:07:30Z");
    const key = randomUUID();
    const body = request({ localStart: `${WEDNESDAY}T10:07` });
    const first = await post(body, key);
    expect(first.statusCode).toBe(201);
    clock.advance({ minutes: 1 });
    const replay = await post(body, key);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers["idempotency-replayed"]).toBe("true");
    expect(replay.json()).toEqual(first.json());
    expect(await appointmentCount()).toBe(1);
    const fresh = await post(body, randomUUID());
    expect(fresh.statusCode).toBe(422);
    expect(fresh.json<Problem>().code).toBe("OUTSIDE_WINDOW");
  });

  it("invalid phone keeps no key row", async () => {
    const key = randomUUID();
    const vins = [newVin()];
    const bad = await post(request({ contact: { name: "Jordan Quill", phone: "12" } }, vins), key);
    expect(bad.statusCode).toBe(400);
    const problem = bad.json<Problem>();
    expect(problem.code).toBe("VALIDATION_FAILED");
    expect(problem.errors?.map((e) => e.path)).toEqual(["contact.phone"]);
    expect(await keyRow(key)).toBeUndefined();
    const good = await post(request({}, vins), key);
    expect(good.statusCode).toBe(201);
  });

  it("an international phone books at a dealership whose country libphonenumber does not know", async () => {
    await t.owner.db
      .updateTable("dealership")
      .set({ country_code: "AQ" })
      .where("id", "=", RIVERSIDE_ID)
      .execute();
    const res = await post(
      request({ contact: { name: "Jordan Quill", phone: "+64 21 123 4567" } }),
    );
    expect(res.statusCode).toBe(201);
    expect(res.json<AppointmentBody>().contact.phone).toBe("+64 21 123 4567");
    const customers = await t.owner.db
      .selectFrom("customer_contact")
      .select("phone_normalised")
      .where("phone_normalised", "=", "+64211234567")
      .execute();
    expect(customers).toHaveLength(1);
  });

  it("a national phone at a dealership whose country libphonenumber does not know is 400 on contact.phone", async () => {
    await t.owner.db
      .updateTable("dealership")
      .set({ country_code: "AQ" })
      .where("id", "=", RIVERSIDE_ID)
      .execute();
    const key = randomUUID();
    const res = await post(
      request({ contact: { name: "Jordan Quill", phone: "021 123 4567" } }),
      key,
    );
    expect(res.statusCode).toBe(400);
    const problem = res.json<Problem>();
    expect(problem.code).toBe("VALIDATION_FAILED");
    expect(problem.errors?.map((e) => e.path)).toEqual(["contact.phone"]);
    expect(await keyRow(key)).toBeUndefined();
  });

  it("replay after access removed is 404", async () => {
    const key = randomUUID();
    const body = request();
    expect((await post(body, key, SAM_ID)).statusCode).toBe(201);
    await t.owner.db
      .deleteFrom("staff_dealership")
      .where("staff_id", "=", SAM_ID)
      .where("dealership_id", "=", RIVERSIDE_ID)
      .execute();
    const replay = await post(body, key, SAM_ID);
    expect(replay.statusCode).toBe(404);
    expect(replay.json<Problem>().code).toBe("NOT_FOUND");
    expect((await keyRow(key))?.response_status).toBe(201);
  });

  describe("replayed refusals and dealership access", () => {
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    const refusals = [
      { status: 409, code: "SLOT_UNAVAILABLE", refused: alignment },
      { status: 422, code: "OUTSIDE_HOURS", refused: { localStart: `${SUNDAY}T10:00` } },
      { status: 404, code: "NOT_FOUND", refused: { serviceTypeId: randomUUID() } },
    ];

    async function removeSamFromRiverside(): Promise<void> {
      await t.owner.db
        .deleteFrom("staff_dealership")
        .where("staff_id", "=", SAM_ID)
        .where("dealership_id", "=", RIVERSIDE_ID)
        .execute();
    }

    function answerOf(res: LightMyRequestResponse) {
      const { requestId, ...body } = res.json<Problem>();
      return {
        status: res.statusCode,
        headers: { ...res.headers, "x-request-id": undefined, date: undefined },
        body,
        carriesOwnRequestId: requestId === res.headers["x-request-id"],
      };
    }

    async function keyRows() {
      return t.owner.db
        .selectFrom("idempotency_key")
        .select(["key", "response_status", sql<string>`response_body::text`.as("body")])
        .orderBy("key")
        .execute();
    }

    it.each(refusals)(
      "a stored $status answers like a stored 201 once access is removed",
      async ({ status, code, refused }) => {
        const bookedKey = randomUUID();
        const booked = request(alignment);
        expect((await post(booked, bookedKey, SAM_ID)).statusCode).toBe(201);
        const refusedKey = randomUUID();
        const refusedBody = request(refused);
        const first = await post(refusedBody, refusedKey, SAM_ID);
        expect(first.statusCode).toBe(status);
        expect(first.json<Problem>().code).toBe(code);
        const storedBefore = await keyRows();

        await removeSamFromRiverside();
        const replayedBooking = answerOf(await post(booked, bookedKey, SAM_ID));
        const replayedRefusal = answerOf(await post(refusedBody, refusedKey, SAM_ID));

        expect(replayedRefusal).toEqual(replayedBooking);
        expect(replayedRefusal.status).toBe(404);
        expect(replayedRefusal.carriesOwnRequestId).toBe(true);
        expect(replayedRefusal.body).toMatchObject({
          code: "NOT_FOUND",
          detail: "Dealership not found",
        });
        expect(replayedRefusal.headers).not.toHaveProperty("idempotency-replayed");
        expect(await keyRows()).toEqual(storedBefore);
      },
    );

    it.each(refusals)(
      "a stored $status replays byte for byte while access is intact",
      async ({ status, refused }) => {
        expect((await post(request(alignment), randomUUID(), SAM_ID)).statusCode).toBe(201);
        const key = randomUUID();
        const body = request(refused);
        const first = await post(body, key, SAM_ID);
        const replay = await post(body, key, SAM_ID);
        expect(first.statusCode).toBe(status);
        expect(replay.statusCode).toBe(status);
        expect(replay.body).toBe(first.body);
        expect(replay.headers["idempotency-replayed"]).toBe("true");
      },
    );

    it("a 404 stored for missing access keeps replaying after access is granted", async () => {
      const key = randomUUID();
      const body = request({ dealershipId: HILLTOP_ID });
      const first = await post(body, key, SAM_ID);
      expect(first.statusCode).toBe(404);
      await t.owner.db
        .insertInto("staff_dealership")
        .values({ staff_id: SAM_ID, dealership_id: HILLTOP_ID, dealer_group_id: NORTHFIELD })
        .execute();
      const replay = await post(body, key, SAM_ID);
      expect(replay.statusCode).toBe(404);
      expect(replay.body).toBe(first.body);
      expect(replay.headers["idempotency-replayed"]).toBe("true");
      expect((await post(body, randomUUID(), SAM_ID)).statusCode).toBe(201);
    });
  });

  it("pool timeout is 503", async () => {
    const pool = createPool(t.app.url, { max: 1, connectionTimeoutMillis: 100 });
    const held = await pool.connect();
    try {
      const busyApp = await makeApp(
        { DB_POOL_MAX: "1", DB_CONNECT_TIMEOUT_MS: "100" },
        createDb(pool),
      );
      const key = randomUUID();
      const res = await post(request(), key, RILEY_ID, busyApp);
      expect(res.statusCode).toBe(503);
      expect(res.json<Problem>().code).toBe("RESOURCE_BUSY");
      expect(["1", "2"]).toContain(res.headers["retry-after"]);
      expect(await keyRow(key)).toBeUndefined();
    } finally {
      held.release();
      await pool.end();
    }
  });

  it("replay shows the current status", async () => {
    const key = randomUUID();
    const body = request();
    const first = await post(body, key);
    expect(first.statusCode).toBe(201);
    const id = first.json<AppointmentBody>().id;
    await t.owner.db
      .updateTable("appointment")
      .set({ status: "cancelled" })
      .where("id", "=", id)
      .execute();
    await t.owner.db
      .insertInto("appointment_cancellation")
      .values({
        appointment_id: id,
        dealer_group_id: NORTHFIELD,
        reason: "test",
        cancelled_by_staff_id: RILEY_ID,
        cancelled_at: NOW,
      })
      .execute();
    const replay = await post(body, key);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers["idempotency-replayed"]).toBe("true");
    expect(replay.json<AppointmentBody>()).toEqual({
      ...first.json<AppointmentBody>(),
      status: "cancelled",
    });
  });

  it("stored answers hold no personal data", async () => {
    const vinA = newVin();
    const vinB = newVin();
    const keys = {
      created: randomUUID(),
      noBay: randomUUID(),
      busy: randomUUID(),
      other: randomUUID(),
      ambiguous: randomUUID(),
    };
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    expect((await post(request(alignment, [vinA]), keys.created)).statusCode).toBe(201);
    const noBay = await post(request(alignment, [vinB]), keys.noBay);
    expect(noBay.json<Problem>().reason).toBe("no_bay");
    const busy = await post(
      request({ dealershipId: HILLTOP_ID, localStart: `${WEDNESDAY}T10:30` }, [vinA]),
      keys.busy,
    );
    expect(busy.json<Problem>().reason).toBe("vehicle_busy");
    expect(
      (await post(request({ localStart: `${WEDNESDAY}T14:00` }, [vinB]), keys.other)).statusCode,
    ).toBe(201);
    const ambiguous = await post(
      request({ localStart: `${WEDNESDAY}T15:00` }, [vinA, vinB]),
      keys.ambiguous,
    );
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json<Problem>().code).toBe("VEHICLE_AMBIGUOUS");

    const rows = await Promise.all(Object.values(keys).map((key) => keyRow(key)));
    expect(rows.map((row) => row?.response_status)).toEqual([201, 409, 409, 201, 409]);
    const stored = rows.map((row) => row?.body ?? "").join("\n");
    for (const value of [...contactValues, contact.phone, vinA, vinB]) {
      expect(stored).not.toContain(value);
    }
    const createdBody = JSON.parse(rows[0]?.body ?? "{}") as Record<string, unknown>;
    expect(Object.keys(createdBody)).toEqual(["appointmentId"]);
  });

  it("ambiguous vehicle gets no alternatives", async () => {
    const vinA = newVin();
    const vinB = newVin();
    expect((await post(request({}, [vinA]))).statusCode).toBe(201);
    expect((await post(request({ localStart: `${WEDNESDAY}T14:00` }, [vinB]))).statusCode).toBe(
      201,
    );
    const res = await post(
      request({ localStart: `${WEDNESDAY}T15:00`, alternatives: { count: 3, withinDays: 1 } }, [
        vinA,
        vinB,
      ]),
    );
    expect(res.statusCode).toBe(409);
    const problem = res.json<Problem>();
    expect(problem.code).toBe("VEHICLE_AMBIGUOUS");
    expect(problem).not.toHaveProperty("alternatives");
    expect(problem).not.toHaveProperty("reason");
  });

  it("closure day is refused", async () => {
    const key = randomUUID();
    const res = await post(
      request({ dealershipId: HILLTOP_ID, localStart: `${HILLTOP_CLOSED_FRIDAY}T10:00` }),
      key,
    );
    expect(res.statusCode).toBe(422);
    expect(res.json<Problem>()).toMatchObject({
      code: "OUTSIDE_HOURS",
      detail: "The dealership is closed for part or all of that time.",
    });
    expect((await keyRow(key))?.response_status).toBe(422);
  });

  it("same key different body is 422", async () => {
    const key = randomUUID();
    expect((await post(request(), key)).statusCode).toBe(201);
    const res = await post(request({ localStart: `${WEDNESDAY}T11:00` }), key);
    expect(res.statusCode).toBe(422);
    expect(res.json<Problem>().code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await appointmentCount()).toBe(1);
  });

  it("missing idempotency key is 400", async () => {
    const res = await post(request(), null);
    expect(res.statusCode).toBe(400);
    expect(res.json<Problem>().code).toBe("VALIDATION_FAILED");
    expect(await appointmentCount()).toBe(0);
  });

  it("blocked technician is never booked", async () => {
    const names: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await post(request({ localStart: `${THURSDAY}T13:00` }));
      expect(res.statusCode).toBe(201);
      const body = res.json<AppointmentBody>();
      expect(body.technician.id).not.toBe(ids.technicians.ben);
      names.push(body.technician.displayName);
    }
    expect(names.sort()).toEqual(["Ana", "Chi", "Dev"]);
  });

  it("bay outage respected", async () => {
    const bays: string[] = [];
    for (const time of ["08:00", "11:00"]) {
      for (let i = 0; i < 2; i++) {
        const res = await post(request({ localStart: `${THURSDAY}T${time}` }));
        expect(res.statusCode).toBe(201);
        bays.push(res.json<AppointmentBody>().bay.name);
      }
      const full = await post(request({ localStart: `${THURSDAY}T${time}` }));
      expect(full.statusCode).toBe(409);
      expect(full.json<Problem>().reason).toBe("no_bay");
    }
    expect(bays).not.toContain("Lift 3");
    const afterOutage = await post(request({ localStart: `${THURSDAY}T12:00` }));
    expect(afterOutage.statusCode).toBe(201);
  });

  it("gap time is 422 DST_GAP", async () => {
    const res = await post(request({ localStart: LONDON_GAP }));
    expect(res.statusCode).toBe(422);
    expect(res.json<Problem>().code).toBe("DST_GAP");
  });

  it("seconds in localStart is 400", async () => {
    const res = await post(request({ localStart: `${WEDNESDAY}T10:00:00` }));
    expect(res.statusCode).toBe(400);
    expect(res.json<Problem>().code).toBe("VALIDATION_FAILED");
  });

  it("an impossible localStart is 400 naming the field and never the value", async () => {
    const cases = [
      { localStart: "2027-02-30T09:00", message: "This date does not exist." },
      { localStart: `${WEDNESDAY}T25:00`, message: "This time does not exist." },
      { localStart: "2100-01-01T09:00", message: "Use a year from 2000 to 2099." },
      { localStart: `${WEDNESDAY} 09:00`, message: "Use the format YYYY-MM-DDTHH:mm." },
    ];
    for (const { localStart, message } of cases) {
      const res = await post(request({ localStart }));
      expect(res.statusCode).toBe(400);
      expect(res.json<Problem>()).toMatchObject({
        code: "VALIDATION_FAILED",
        errors: [{ path: "localStart", message }],
      });
      expect(res.body).not.toContain(localStart);
    }
  });

  it("a start after closing time is 422 OUTSIDE_HOURS about opening hours", async () => {
    const res = await post(request({ localStart: `${WEDNESDAY}T17:30` }));
    expect(res.statusCode).toBe(422);
    expect(res.json<Problem>()).toMatchObject({
      code: "OUTSIDE_HOURS",
      detail: "The appointment does not fit the opening hours",
    });
  });

  it("closed Sunday is 422 OUTSIDE_HOURS", async () => {
    const res = await post(request({ localStart: `${SUNDAY}T10:00` }));
    expect(res.statusCode).toBe(422);
    expect(res.json<Problem>()).toMatchObject({
      code: "OUTSIDE_HOURS",
      detail: "The dealership is closed on that day.",
    });
  });

  it("other staff's dealership is 404", async () => {
    const key = randomUUID();
    const res = await post(request({ dealershipId: HILLTOP_ID }), key, SAM_ID);
    expect(res.statusCode).toBe(404);
    expect(res.json<Problem>().code).toBe("NOT_FOUND");
    expect((await keyRow(key))?.response_status).toBe(404);
  });

  it("service not offered is 404", async () => {
    const res = await post(
      request({ dealershipId: HILLTOP_ID, serviceTypeId: ids.serviceTypes.alignment }),
    );
    expect(res.statusCode).toBe(404);
    expect(res.json<Problem>().code).toBe("NOT_FOUND");
  });

  it("audit row written with request id and no personal values", async () => {
    const vin = newVin();
    const res = await post(request({}, [vin]));
    expect(res.statusCode).toBe(201);
    const body = res.json<AppointmentBody>();
    const rows = await t.owner.db
      .selectFrom("audit_entry")
      .select([
        "request_id",
        "dealer_group_id",
        "entity_id",
        "customer_ids",
        sql<string>`changes::text`.as("changes"),
      ])
      .where("action", "=", "appointment.created")
      .execute();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.request_id).toBe(res.headers["x-request-id"]);
    expect(row.dealer_group_id).toBe(NORTHFIELD);
    expect(row.entity_id).toBe(body.id);
    expect(row.customer_ids).toHaveLength(1);
    expect(JSON.parse(row.changes)).toEqual({
      dealershipId: RIVERSIDE_ID,
      serviceTypeId: ids.serviceTypes.oil,
      bayId: body.bay.id,
      technicianId: body.technician.id,
      localStart: `${WEDNESDAY}T10:00`,
      timeZone: "Europe/London",
    });
    for (const value of [...contactValues, contact.phone, vin]) {
      expect(row.changes).not.toContain(value);
    }
  });

  it("server timing reports lock wait", async () => {
    const timedApp = await makeApp({ SERVER_TIMING: "true", ...PATIENT });
    const lockKey = dealershipLockKey(RIVERSIDE_ID);
    const held = await holdAdvisoryLock(lockKey);
    let released = false;
    try {
      const pending = post(request(), randomUUID(), RILEY_ID, timedApp);
      await waitUntilAdvisoryWait(lockKey[1]);
      await sleep(200);
      await held.release();
      released = true;
      const res = await pending;
      expect(res.statusCode).toBe(201);
      const header = String(res.headers["server-timing"]);
      expect(header).toMatch(/^db;dur=\d+\.\d, lock;dur=\d+\.\d$/);
      const [, db, lock] = /^db;dur=([\d.]+), lock;dur=([\d.]+)$/.exec(header) ?? [];
      expect(Number(db)).toBeGreaterThan(0);
      expect(Number(lock)).toBeGreaterThanOrEqual(150);
    } finally {
      if (!released) await held.release();
    }
  });

  it("lock wait cap returns 503", { timeout: HELD_LOCK_TEST_TIMEOUT_MS }, async () => {
    const cappedApp = await makeApp(SHORT_LOCK_WAIT);
    const held = await holdAdvisoryLock(dealershipLockKey(RIVERSIDE_ID));
    const giveUp = setTimeout(() => void held.release(), GIVE_UP_MS);
    const key = randomUUID();
    try {
      const res = await post(request(), key, RILEY_ID, cappedApp);
      expect(res.statusCode).toBe(503);
      expect(res.json<Problem>().code).toBe("RESOURCE_BUSY");
      expect(["1", "2"]).toContain(res.headers["retry-after"]);
    } finally {
      clearTimeout(giveUp);
      await held.release();
    }
    expect(await keyRow(key)).toBeUndefined();
    expect(await appointmentCount()).toBe(0);
  });

  it("an existing vehicle's row is locked before the dealership lock", async () => {
    const vin = newVin();
    const first = await post(request({}, [vin]));
    expect(first.statusCode).toBe(201);
    const vehicleId = first.json<AppointmentBody>().vehicleId;
    const patientApp = await makeApp(PATIENT);
    const lockKey = dealershipLockKey(RIVERSIDE_ID);
    const rowHolder = await t.owner.pool.connect();
    const held = await holdAdvisoryLock(lockKey);
    let rowReleased = false;
    let released = false;
    try {
      await rowHolder.query("begin");
      await rowHolder.query("select id from vehicle where id = $1 for no key update", [vehicleId]);
      const pending = post(
        request({ localStart: `${WEDNESDAY}T14:00` }, [vin]),
        randomUUID(),
        RILEY_ID,
        patientApp,
      );
      const waits = await waitingLockTypes();
      expect(waits.length).toBeGreaterThan(0);
      expect(waits).not.toContain("advisory");
      await rowHolder.query("rollback");
      rowReleased = true;
      await waitUntilAdvisoryWait(lockKey[1]);
      await held.release();
      released = true;
      const res = await pending;
      expect(res.statusCode).toBe(201);
    } finally {
      if (!rowReleased) await rowHolder.query("rollback");
      rowHolder.release();
      if (!released) await held.release();
    }
  });

  it("closure added while waiting for the lock is 422 and leaves no rows", async () => {
    const patientApp = await makeApp(PATIENT);
    const lockKey = dealershipLockKey(RIVERSIDE_ID);
    const held = await holdAdvisoryLock(lockKey);
    const key = randomUUID();
    let released = false;
    try {
      const pending = post(
        request({ contact: { name: "New Person", email: "new.person@example.test" } }),
        key,
        RILEY_ID,
        patientApp,
      );
      await waitUntilAdvisoryWait(lockKey[1]);
      await held.client.query(
        "insert into blocked_time (dealership_id, kind, starts_at, ends_at) values ($1, 'closure', $2, $3)",
        [RIVERSIDE_ID, `${WEDNESDAY}T00:00:00Z`, "2027-01-14T00:00:00Z"],
      );
      await held.release();
      released = true;
      const res = await pending;
      expect(res.statusCode).toBe(422);
      expect(res.json<Problem>()).toMatchObject({
        code: "OUTSIDE_HOURS",
        detail: "The dealership is closed for part or all of that time.",
      });
      expect(res.json<Problem>()).not.toHaveProperty("alternatives");
    } finally {
      if (!released) await held.release();
    }
    expect((await keyRow(key))?.response_status).toBe(422);
    const counts = await Promise.all(
      (["customer", "vehicle", "audit_entry", "appointment"] as const).map(async (table) => {
        const row = await t.owner.db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .executeTakeFirstOrThrow();
        return Number(row.n);
      }),
    );
    expect(counts).toEqual([0, 0, 0, 0]);
  });
});

async function holdUncommittedAppointment(args: {
  dealershipId: string;
  serviceTypeId: string;
  bayId: string;
  technicianId: string;
  vehicleId?: string;
  startsAt: string;
  endsAt: string;
}): Promise<pg.PoolClient> {
  const client = await t.owner.pool.connect();
  await client.query("begin");
  let vehicleId = args.vehicleId;
  if (vehicleId === undefined) {
    vehicleId = randomUUID();
    await client.query("insert into vehicle (id, dealer_group_id) values ($1, $2)", [
      vehicleId,
      NORTHFIELD,
    ]);
  }
  await client.query(
    `insert into appointment (dealer_group_id, dealership_id, service_type_id, vehicle_id, bay_id,
       technician_id, local_start, time_zone, starts_at, ends_at, status, channel, created_by_staff_id)
     values ($1, $2, $3, $4, $5, $6, $7, 'Europe/London', $8, $9, 'confirmed', 'staff', $10)`,
    [
      NORTHFIELD,
      args.dealershipId,
      args.serviceTypeId,
      vehicleId,
      args.bayId,
      args.technicianId,
      args.startsAt.slice(0, 16),
      args.startsAt,
      args.endsAt,
      RILEY_ID,
    ],
  );
  return client;
}

async function finish(client: pg.PoolClient, command: "commit" | "rollback"): Promise<void> {
  await client.query(command);
  client.release();
}

describe("candidate inserts", () => {
  it(
    "a slow statement after the dealership lock gets only the time left",
    { timeout: HELD_LOCK_TEST_TIMEOUT_MS },
    async () => {
      const patientApp = await makeApp(PATIENT);
      const blocker = await holdUncommittedAppointment({
        dealershipId: RIVERSIDE_ID,
        serviceTypeId: ids.serviceTypes.alignment,
        bayId: ids.bays.riversideAlignment1,
        technicianId: ids.technicians.ana,
        startsAt: `${WEDNESDAY}T10:00:00Z`,
        endsAt: `${WEDNESDAY}T11:00:00Z`,
      });
      let blockerFinished = false;
      const finishBlocker = async () => {
        if (blockerFinished) return;
        blockerFinished = true;
        await finish(blocker, "rollback");
      };
      const giveUp = setTimeout(() => void finishBlocker(), GIVE_UP_MS);
      const lockKey = dealershipLockKey(RIVERSIDE_ID);
      const held = await holdAdvisoryLock(lockKey);
      const monotonic = freezeMonotonicClock();
      try {
        const pending = post(
          request({ serviceTypeId: ids.serviceTypes.alignment }),
          randomUUID(),
          RILEY_ID,
          patientApp,
        );
        await waitUntilAdvisoryWait(lockKey[1]);
        monotonic.set(PATIENT_MS - TIME_LEFT_MS);
        await held.release();
        const res = await pending;
        expect(res.statusCode).toBe(503);
        expect(res.json<Problem>().code).toBe("RESOURCE_BUSY");
      } finally {
        monotonic.restore();
        clearTimeout(giveUp);
        await held.release();
        await finishBlocker();
      }
    },
  );

  it("a vehicle overlap that slips past the pre-check is refused vehicle_busy", async () => {
    const vin = newVin();
    const first = await post(request({ localStart: `${WEDNESDAY}T14:00` }, [vin]));
    expect(first.statusCode).toBe(201);
    const vehicleId = first.json<AppointmentBody>().vehicleId;
    const patientApp = await makeApp(PATIENT);
    const blocker = await holdUncommittedAppointment({
      dealershipId: HILLTOP_ID,
      serviceTypeId: ids.serviceTypes.oil,
      bayId: ids.bays.hilltopLift1,
      technicianId: ids.technicians.eve,
      vehicleId,
      startsAt: `${WEDNESDAY}T10:00:00Z`,
      endsAt: `${WEDNESDAY}T10:45:00Z`,
    });
    let finished = false;
    try {
      const pending = post(
        request({ localStart: `${WEDNESDAY}T10:00` }, [vin]),
        randomUUID(),
        RILEY_ID,
        patientApp,
      );
      const waits = await waitingLockTypes();
      expect(waits).toContain("transactionid");
      await finish(blocker, "commit");
      finished = true;
      const res = await pending;
      expect(res.statusCode).toBe(409);
      expect(res.json<Problem>()).toMatchObject({
        code: "SLOT_UNAVAILABLE",
        reason: "vehicle_busy",
      });
    } finally {
      if (!finished) await finish(blocker, "rollback");
    }
  });

  it("a bay or technician conflict at insert moves on to the next candidate", async () => {
    const patientApp = await makeApp(PATIENT);
    const blocker = await holdUncommittedAppointment({
      dealershipId: RIVERSIDE_ID,
      serviceTypeId: ids.serviceTypes.oil,
      bayId: ids.bays.riversideLift1,
      technicianId: ids.technicians.ana,
      startsAt: `${WEDNESDAY}T10:00:00Z`,
      endsAt: `${WEDNESDAY}T10:45:00Z`,
    });
    let finished = false;
    try {
      const pending = post(
        request({ localStart: `${WEDNESDAY}T10:00` }),
        randomUUID(),
        RILEY_ID,
        patientApp,
      );
      const waits = await waitingLockTypes();
      expect(waits).toContain("transactionid");
      await finish(blocker, "commit");
      finished = true;
      const res = await pending;
      expect(res.statusCode).toBe(201);
      const body = res.json<AppointmentBody>();
      expect(body.bay.id).not.toBe(ids.bays.riversideLift1);
      expect(body.technician.id).not.toBe(ids.technicians.ana);
    } finally {
      if (!finished) await finish(blocker, "rollback");
    }
  });
});

describe("refusal details", () => {
  it("no_bay says no bay is free", async () => {
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    expect((await post(request(alignment))).statusCode).toBe(201);
    const res = await post(request(alignment));
    expect(res.statusCode).toBe(409);
    expect(res.json<Problem>()).toMatchObject({
      code: "SLOT_UNAVAILABLE",
      reason: "no_bay",
      detail: "No suitable bay is free at this time.",
    });
  });

  it("no_technician says no qualified technician is free", async () => {
    await t.owner.db
      .insertInto("blocked_time")
      .values({
        dealership_id: RIVERSIDE_ID,
        kind: "technician_absence",
        technician_id: ids.technicians.ben,
        starts_at: `${SATURDAY}T09:00:00Z`,
        ends_at: `${SATURDAY}T10:00:00Z`,
      })
      .execute();
    const res = await post(request({ localStart: `${SATURDAY}T09:00` }));
    expect(res.statusCode).toBe(409);
    expect(res.json<Problem>()).toMatchObject({
      code: "SLOT_UNAVAILABLE",
      reason: "no_technician",
      detail: "No qualified technician is free at this time.",
    });
  });

  it("vehicle_busy says the vehicle already has an overlapping appointment", async () => {
    const vin = newVin();
    expect((await post(request({}, [vin]))).statusCode).toBe(201);
    const res = await post(
      request({ dealershipId: HILLTOP_ID, localStart: `${WEDNESDAY}T10:30` }, [vin]),
    );
    expect(res.statusCode).toBe(409);
    expect(res.json<Problem>()).toMatchObject({
      code: "SLOT_UNAVAILABLE",
      reason: "vehicle_busy",
      detail: "This vehicle already has an appointment that overlaps this time.",
    });
  });

  it("taken says another booking took the free bay and technician", async () => {
    const patientApp = await makeApp(PATIENT);
    const blocker = await holdUncommittedAppointment({
      dealershipId: RIVERSIDE_ID,
      serviceTypeId: ids.serviceTypes.alignment,
      bayId: ids.bays.riversideAlignment1,
      technicianId: ids.technicians.ana,
      startsAt: `${WEDNESDAY}T10:00:00Z`,
      endsAt: `${WEDNESDAY}T11:00:00Z`,
    });
    let finished = false;
    try {
      const pending = post(
        request({ serviceTypeId: ids.serviceTypes.alignment }),
        randomUUID(),
        RILEY_ID,
        patientApp,
      );
      const waits = await waitingLockTypes();
      expect(waits).toContain("transactionid");
      await finish(blocker, "commit");
      finished = true;
      const res = await pending;
      expect(res.statusCode).toBe(409);
      expect(res.json<Problem>()).toMatchObject({
        code: "SLOT_UNAVAILABLE",
        reason: "taken",
        detail: "Another booking took the last free bay and technician for this time.",
      });
    } finally {
      if (!finished) await finish(blocker, "rollback");
    }
  });

  it("an ambiguous vehicle says the identifiers match more than one vehicle", async () => {
    const vinA = newVin();
    const vinB = newVin();
    expect((await post(request({}, [vinA]))).statusCode).toBe(201);
    expect((await post(request({ localStart: `${WEDNESDAY}T14:00` }, [vinB]))).statusCode).toBe(
      201,
    );
    const res = await post(request({ localStart: `${WEDNESDAY}T15:00` }, [vinA, vinB]));
    expect(res.statusCode).toBe(409);
    expect(res.json<Problem>()).toMatchObject({
      code: "VEHICLE_AMBIGUOUS",
      detail: "The vehicle identifiers match more than one vehicle",
    });
  });

  it("a refusal stored with older wording replays byte for byte", async () => {
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    expect((await post(request(alignment))).statusCode).toBe(201);
    const key = randomUUID();
    const body = request(alignment);
    expect((await post(body, key)).statusCode).toBe(409);
    const olderWording = "No bay and technician are free for that start";
    const stored = await keyRow(key);
    const olderBody = (stored?.body ?? "").replace(
      "No suitable bay is free at this time.",
      olderWording,
    );
    expect(olderBody).toContain(olderWording);
    await t.owner.db
      .updateTable("idempotency_key")
      .set({ response_body: olderBody })
      .where("key", "=", key)
      .execute();
    const replay = await post(body, key);
    expect(replay.statusCode).toBe(409);
    expect(replay.headers["idempotency-replayed"]).toBe("true");
    expect(replay.json<Problem>().detail).toBe(olderWording);
  });
});

const riley: StaffMember = {
  id: RILEY_ID,
  dealerGroupId: NORTHFIELD,
  displayName: "Riley",
  dealershipIds: [RIVERSIDE_ID, HILLTOP_ID],
};

function loggingDb(queries: CompiledQuery[]): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: t.app.pool }),
    log(event) {
      queries.push(event.query);
    },
  });
}

function lockStep(query: CompiledQuery): string | null {
  const text = query.sql.toLowerCase();
  if (text.startsWith("start transaction") || text === "begin") return text;
  if (text.startsWith('insert into "idempotency_key"')) return "key";
  if (text.startsWith("select pg_advisory_xact_lock")) {
    return query.parameters[0] === 10 ? "dealership" : "identity";
  }
  if (text.includes("for no key update")) return "vehicle";
  if (text.startsWith('insert into "appointment"')) return "appointment";
  return null;
}

function vehiclesReadForAlternatives(queries: CompiledQuery[]): unknown[] | null {
  const searchStart = queries.findIndex((query) => query.sql === 'savepoint "alts"');
  if (searchStart === -1) return null;
  return queries
    .slice(searchStart)
    .filter((query) => query.sql.includes('from "appointment" where "vehicle_id" = $1'))
    .map((query) => query.parameters[0]);
}

describe("book", () => {
  let deadlockRetries: DeadlockRetries;

  beforeEach(() => {
    deadlockRetries = countDeadlockRetries();
  });

  afterEach(() => {
    deadlockRetries.restore();
  });

  it("takes its locks in the fixed order inside an explicit READ COMMITTED transaction", async () => {
    const vin = newVin();
    const deps = { db: t.app.db, clock, config: configWith(), random: () => 0.1 };
    const command = (localStart: string) => ({
      staff: riley,
      idempotencyKey: randomUUID(),
      requestId: "order-test",
      request: {
        dealershipId: RIVERSIDE_ID,
        serviceTypeId: ids.serviceTypes.oil,
        localStart,
        vehicle: { identifiers: [{ type: "vin" as const, value: vin }] },
        contact: { name: "Order Case", email: "order.case@example.test", phone: "020 7946 0456" },
      },
    });
    expect((await book(deps, command(`${WEDNESDAY}T10:00`))).status).toBe(201);
    const queries: CompiledQuery[] = [];
    const result = await book({ ...deps, db: loggingDb(queries) }, command(`${WEDNESDAY}T14:00`));
    expect(result.status).toBe(201);
    const steps = queries.map(lockStep).filter((step) => step !== null);
    expect(steps).toEqual([
      "start transaction isolation level read committed",
      "key",
      "identity",
      "identity",
      "identity",
      "vehicle",
      "dealership",
      "appointment",
    ]);
  });

  it("a deadlock is retried once and then books", async () => {
    const staff = riley;
    const email = "deadlock.case@example.test";
    const [emailKey] = identityLockKeys({
      dealerGroupId: NORTHFIELD,
      email,
      phone: null,
      identifiers: [],
    });
    const lockKey = dealershipLockKey(RIVERSIDE_ID);
    const held = await holdAdvisoryLock(lockKey);
    let released = false;
    try {
      const pending = book(
        { db: t.app.db, clock, config: configWith(PATIENT), random: () => 0.1 },
        {
          staff,
          idempotencyKey: randomUUID(),
          requestId: "deadlock-test",
          request: {
            dealershipId: RIVERSIDE_ID,
            serviceTypeId: ids.serviceTypes.oil,
            localStart: `${WEDNESDAY}T10:00`,
            vehicle: { identifiers: [{ type: "vin", value: newVin() }] },
            contact: { name: "Deadlock Case", email },
          },
        },
      );
      await waitUntilAdvisoryWait(lockKey[1]);
      const crossing = held.client.query("select pg_advisory_xact_lock($1, $2)", emailKey);
      await crossing;
      await held.release();
      released = true;
      const result = await pending;
      expect(result.status).toBe(201);
      expect(deadlockRetries.count()).toBe(1);
      expect(result.replayed).toBe(false);
    } finally {
      if (!released) await held.release();
    }
    expect(await appointmentCount()).toBe(1);
  });

  it("a second deadlock answers 503 busy without keeping the key", async () => {
    const key = randomUUID();
    let keyInserts = 0;
    const deadlockOnKeyInsert: KyselyPlugin = {
      transformQuery(args) {
        const node = args.node;
        if (InsertQueryNode.is(node) && node.into?.table.identifier.name === "idempotency_key") {
          keyInserts += 1;
          throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
        }
        return node;
      },
      transformResult: (args) => Promise.resolve(args.result),
    };
    const result = await book(
      {
        db: t.app.db.withPlugin(deadlockOnKeyInsert),
        clock,
        config: configWith(),
        random: () => 0.9,
      },
      {
        staff: riley,
        idempotencyKey: key,
        requestId: "two-deadlocks",
        request: request() as CreateAppointmentRequest,
      },
    );
    expect(keyInserts).toBe(2);
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ code: "RESOURCE_BUSY", requestId: "two-deadlocks" });
    expect(deadlockRetries.count()).toBe(1);
    expect(result.retryAfterSeconds).toBe(2);
    expect(await keyRow(key)).toBeUndefined();
  });

  it("a refusal searches alternatives around the matched vehicle, or none for a vehicle it created", async () => {
    const search = async (overrides: Record<string, unknown>, vin: string) => {
      const queries: CompiledQuery[] = [];
      const result = await book(
        { db: loggingDb(queries), clock, config: configWith(PATIENT), random: () => 0.1 },
        {
          staff: riley,
          idempotencyKey: randomUUID(),
          requestId: "refusal-vehicle",
          request: CreateAppointmentRequest.parse(
            request({ alternatives: { count: 3, withinDays: 0 }, ...overrides }, [vin]),
          ),
        },
      );
      return { result, vehicleIds: vehiclesReadForAlternatives(queries) };
    };
    const vehicleIdOf = ({ result }: Awaited<ReturnType<typeof search>>) => {
      if (result.status !== 201) throw new Error(`expected 201, got ${String(result.status)}`);
      return result.body.vehicleId;
    };
    const startsOf = ({ result }: Awaited<ReturnType<typeof search>>) =>
      SlotUnavailableProblem.parse(result.body).alternatives?.map(
        (alternative) => alternative.localStart,
      );
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };

    const alignedVin = newVin();
    const aligned = await search(alignment, alignedVin);
    expect(aligned.vehicleIds).toBeNull();

    const busy = await search(
      { dealershipId: HILLTOP_ID, localStart: `${WEDNESDAY}T10:30` },
      alignedVin,
    );
    expect(busy.result.body).toMatchObject({ reason: "vehicle_busy" });
    expect(busy.vehicleIds).toEqual([vehicleIdOf(aligned)]);

    const oiledVin = newVin();
    const oiled = await search({ localStart: `${WEDNESDAY}T11:00` }, oiledVin);
    const knownNoBay = await search(alignment, oiledVin);
    expect(knownNoBay.result.body).toMatchObject({ reason: "no_bay" });
    expect(knownNoBay.vehicleIds).toEqual([vehicleIdOf(oiled)]);
    expect(startsOf(knownNoBay)).toEqual(
      ["09:00", "08:45", "08:30"].map((time) => `${WEDNESDAY}T${time}`),
    );

    const newNoBay = await search(alignment, newVin());
    expect(newNoBay.result.body).toMatchObject({ reason: "no_bay" });
    expect(newNoBay.vehicleIds).toEqual([]);
    expect(startsOf(newNoBay)).toEqual(
      ["09:00", "11:00", "08:45"].map((time) => `${WEDNESDAY}T${time}`),
    );
  });
});
