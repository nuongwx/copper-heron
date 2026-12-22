import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { dealershipLockKey } from "../../src/booking/locks.js";
import { loadConfig } from "../../src/config.js";
import {
  DISTRICT_7_ID,
  HILLTOP_ID,
  LINH_ID,
  RILEY_ID,
  RIVERSIDE_ID,
  SAM_ID,
  SEED_IDS,
} from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { testClock } from "../../src/time/clock.js";
import { freezeMonotonicClock } from "../support/frozen-clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2027-01-13T07:00:00Z";
const WEDNESDAY = "2027-01-13";
const THURSDAY = "2027-01-14";
const NORTHFIELD = SEED_IDS.dealerGroups.northfield;
const ids = SEED_IDS;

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

const contact = { name: "Jordan Quill", email: "jordan.quill@example.test" };

interface Problem {
  code: string;
  detail: string;
  status: number;
  requestId: string;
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
  createdAt: string;
}

interface DayBoardBody {
  dealershipId: string;
  date: string;
  timeZone: string;
  bays: Array<{ id: string; name: string }>;
  technicians: Array<{ id: string; displayName: string }>;
  appointments: AppointmentBody[];
}

let vinCounter = 0;

function newVin(): string {
  vinCounter += 1;
  return `WVWZZZ1KZ${String(vinCounter).padStart(8, "0")}`;
}

function bookingBody(overrides: Record<string, unknown> = {}) {
  return {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId: ids.serviceTypes.oil,
    localStart: `${WEDNESDAY}T10:00`,
    vehicle: { identifiers: [{ type: "vin", value: newVin() }] },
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

let t: TestDatabase;
let app: FastifyInstance;
let clock: ReturnType<typeof testClock>;
const extraApps: FastifyInstance[] = [];

async function makeApp(overrides: Record<string, string> = {}): Promise<FastifyInstance> {
  const made = await buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
      DEV_STAND_IN_AUTH: "true",
      ...overrides,
    }),
    db: t.app.db,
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

async function book(
  overrides: Record<string, unknown> = {},
  staffId: string = RILEY_ID,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: "/api/appointments",
    headers: { "x-dev-staff-id": staffId, "idempotency-key": randomUUID() },
    payload: bookingBody(overrides),
  });
}

async function booked(
  overrides: Record<string, unknown> = {},
  staffId: string = RILEY_ID,
): Promise<AppointmentBody> {
  const res = await book(overrides, staffId);
  expect(res.statusCode).toBe(201);
  return res.json<AppointmentBody>();
}

function cancel(
  id: string,
  reason = "Customer asked to cancel",
  staffId: string = RILEY_ID,
  target: FastifyInstance = app,
): Promise<LightMyRequestResponse> {
  return target.inject({
    method: "POST",
    url: `/api/appointments/${id}/cancel`,
    headers: { "x-dev-staff-id": staffId },
    payload: { reason },
  });
}

function getDetail(id: string, staffId: string = RILEY_ID): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "GET",
    url: `/api/appointments/${id}`,
    headers: { "x-dev-staff-id": staffId },
  });
}

function getBoard(
  dealershipId: string,
  date: string,
  staffId: string = RILEY_ID,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "GET",
    url: `/api/appointments?dealershipId=${dealershipId}&date=${date}`,
    headers: { "x-dev-staff-id": staffId },
  });
}

async function statusOf(id: string): Promise<string> {
  const row = await t.owner.db
    .selectFrom("appointment")
    .select("status")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return row.status;
}

async function cancellationRows(id: string) {
  return t.owner.db
    .selectFrom("appointment_cancellation")
    .select([
      "dealer_group_id",
      "reason",
      "cancelled_by_staff_id",
      sql<string>`to_json(cancelled_at)#>>'{}'`.as("cancelled_at"),
    ])
    .where("appointment_id", "=", id)
    .execute();
}

async function cancelAudits(id: string) {
  return t.owner.db
    .selectFrom("audit_entry")
    .select([
      "dealer_group_id",
      "actor_staff_id",
      "request_id",
      "entity_type",
      "customer_ids",
      sql<string>`changes::text`.as("changes"),
    ])
    .where("action", "=", "appointment.cancelled")
    .where("entity_id", "=", id)
    .execute();
}

async function moveAppointment(id: string, start: Temporal.ZonedDateTime): Promise<void> {
  const row = await t.owner.db
    .selectFrom("appointment")
    .select(sql<number>`extract(epoch from ends_at - starts_at)::int`.as("seconds"))
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  await t.owner.db
    .updateTable("appointment")
    .set({
      local_start: start.toPlainDateTime().toString({ smallestUnit: "minute" }),
      starts_at: start.toInstant().toString(),
      ends_at: start.toInstant().add({ seconds: row.seconds }).toString(),
    })
    .where("id", "=", id)
    .execute();
}

async function shiftAppointment(id: string, localStart: string, timeZone: string): Promise<void> {
  await moveAppointment(id, Temporal.PlainDateTime.from(localStart).toZonedDateTime(timeZone));
}

async function moveAppointmentToInstant(id: string, instant: string): Promise<void> {
  await moveAppointment(id, Temporal.Instant.from(instant).toZonedDateTimeISO("Europe/London"));
}

interface HeldRow {
  release(): Promise<void>;
}

async function holdForUpdate(table: "appointment" | "staff_member", id: string): Promise<HeldRow> {
  const client = await t.owner.pool.connect();
  await client.query("begin");
  await client.query(`select id from ${table} where id = $1 for update`, [id]);
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await client.query("rollback");
      client.release();
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilSomeLockWaits(): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const { rows } = await sql<{ n: string }>`
      select count(*)::text as n from pg_locks where not granted
    `.execute(t.owner.db);
    if (Number(rows[0].n) > 0) return;
    await sleep(10);
  }
  throw new Error("nothing ever waited on a lock");
}

describe("POST /api/appointments/:id/cancel", () => {
  it("cancel frees the slot", async () => {
    const alignment = { serviceTypeId: ids.serviceTypes.alignment };
    const first = await booked(alignment);
    expect((await book(alignment)).statusCode).toBe(409);
    const res = await cancel(first.id);
    expect(res.statusCode).toBe(200);
    expect(res.json<AppointmentBody>()).toEqual({ ...first, status: "cancelled" });
    const again = await book(alignment);
    expect(again.statusCode).toBe(201);
    expect(again.json<AppointmentBody>().bay.id).toBe(first.bay.id);
    expect(await statusOf(first.id)).toBe("cancelled");
  });

  it("records who cancelled, when and why", async () => {
    const appointment = await booked();
    const res = await cancel(appointment.id, "Car sold");
    expect(res.statusCode).toBe(200);
    expect(await cancellationRows(appointment.id)).toEqual([
      {
        dealer_group_id: NORTHFIELD,
        reason: "Car sold",
        cancelled_by_staff_id: RILEY_ID,
        cancelled_at: "2027-01-13T07:00:00+00:00",
      },
    ]);
  });

  it("repeat cancel returns 200", async () => {
    const appointment = await booked();
    expect((await cancel(appointment.id, "first")).statusCode).toBe(200);
    const repeat = await cancel(appointment.id, "second");
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json<AppointmentBody>()).toEqual({ ...appointment, status: "cancelled" });
    const rows = await cancellationRows(appointment.id);
    expect(rows.map((row) => row.reason)).toEqual(["first"]);
    expect(await cancelAudits(appointment.id)).toHaveLength(1);
  });

  it("cancel after start allowed for staff", async () => {
    const appointment = await booked({ localStart: `${WEDNESDAY}T10:00` });
    clock.set(`${WEDNESDAY}T10:20:00Z`);
    const res = await cancel(appointment.id);
    expect(res.statusCode).toBe(200);
    expect(res.json<AppointmentBody>().status).toBe("cancelled");
    expect((await cancellationRows(appointment.id))[0].cancelled_at).toBe(
      "2027-01-13T10:20:00+00:00",
    );
  });

  it("cancel by staff without access is 404", async () => {
    const appointment = await booked({ dealershipId: HILLTOP_ID });
    const res = await cancel(appointment.id, "not mine", SAM_ID);
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(res.json<Problem>()).toMatchObject({
      code: "NOT_FOUND",
      detail: "Appointment not found",
    });
    expect(await statusOf(appointment.id)).toBe("confirmed");
    expect(await cancellationRows(appointment.id)).toEqual([]);
    expect(await cancelAudits(appointment.id)).toEqual([]);
  });

  it("cancel by staff of another dealer group is 404 and changes nothing", async () => {
    const appointment = await booked();
    const res = await cancel(appointment.id, "not my group", LINH_ID);
    expect(res.statusCode).toBe(404);
    expect(res.json<Problem>()).toMatchObject({
      code: "NOT_FOUND",
      detail: "Appointment not found",
    });
    expect(await statusOf(appointment.id)).toBe("confirmed");
    expect(await cancellationRows(appointment.id)).toEqual([]);
    expect(await cancelAudits(appointment.id)).toEqual([]);
  });

  it("cancel by staff without access does not wait on the row lock", async () => {
    const appointment = await booked({ dealershipId: HILLTOP_ID });
    const cappedApp = await makeApp(SHORT_LOCK_WAIT);
    const held = await holdForUpdate("appointment", appointment.id);
    try {
      const res = await cancel(appointment.id, "not mine", SAM_ID, cappedApp);
      expect(res.statusCode).toBe(404);
      expect(res.json<Problem>().detail).toBe("Appointment not found");
    } finally {
      await held.release();
    }
    expect(await statusOf(appointment.id)).toBe("confirmed");
  });

  it(
    "after waiting on the row a cancel gets only the time left for its later statements",
    { timeout: HELD_LOCK_TEST_TIMEOUT_MS },
    async () => {
      const appointment = await booked();
      const patientApp = await makeApp(PATIENT);
      const rowHeld = await holdForUpdate("appointment", appointment.id);
      const staffHeld = await holdForUpdate("staff_member", RILEY_ID);
      const giveUp = setTimeout(() => {
        void rowHeld.release();
        void staffHeld.release();
      }, GIVE_UP_MS);
      const monotonic = freezeMonotonicClock();
      try {
        const pending = cancel(appointment.id, "late", RILEY_ID, patientApp);
        await waitUntilSomeLockWaits();
        monotonic.set(PATIENT_MS - TIME_LEFT_MS);
        await rowHeld.release();
        const res = await pending;
        expect(res.statusCode).toBe(503);
        expect(res.json<Problem>().code).toBe("RESOURCE_BUSY");
        expect(["1", "2"]).toContain(res.headers["retry-after"]);
      } finally {
        monotonic.restore();
        clearTimeout(giveUp);
        await rowHeld.release();
        await staffHeld.release();
      }
      expect(await statusOf(appointment.id)).toBe("confirmed");
      expect(await cancellationRows(appointment.id)).toEqual([]);
    },
  );

  it("cancel by staff without access to an already cancelled booking is 404", async () => {
    const appointment = await booked({ dealershipId: HILLTOP_ID });
    expect((await cancel(appointment.id)).statusCode).toBe(200);
    const res = await cancel(appointment.id, "not mine", SAM_ID);
    expect(res.statusCode).toBe(404);
    expect(res.json<Problem>().detail).toBe("Appointment not found");
  });

  it("cancel of a missing booking is 404", async () => {
    const res = await cancel(randomUUID());
    expect(res.statusCode).toBe(404);
    expect(res.json<Problem>().detail).toBe("Appointment not found");
  });

  it("audit entry for cancel has no reason text", async () => {
    const appointment = await booked();
    const reason = "Owner moved abroad unexpectedly";
    const res = await cancel(appointment.id, reason);
    expect(res.statusCode).toBe(200);
    const audits = await cancelAudits(appointment.id);
    expect(audits).toHaveLength(1);
    const [audit] = audits;
    expect(audit.dealer_group_id).toBe(NORTHFIELD);
    expect(audit.actor_staff_id).toBe(RILEY_ID);
    expect(audit.entity_type).toBe("appointment");
    expect(audit.request_id).toBe(res.headers["x-request-id"]);
    expect(audit.customer_ids).toHaveLength(1);
    expect(JSON.parse(audit.changes)).toEqual({ from: "confirmed", to: "cancelled" });
    expect(audit.changes).not.toContain(reason);
    expect(audit.changes).not.toContain("moved");
  });

  it("cancel of an arrived booking is 409 STATE_CHANGED", async () => {
    const appointment = await booked();
    await t.owner.db
      .updateTable("appointment")
      .set({ status: "arrived" })
      .where("id", "=", appointment.id)
      .execute();
    const res = await cancel(appointment.id);
    expect(res.statusCode).toBe(409);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(res.json<Problem>().code).toBe("STATE_CHANGED");
    expect(await statusOf(appointment.id)).toBe("arrived");
    expect(await cancellationRows(appointment.id)).toEqual([]);
    expect(await cancelAudits(appointment.id)).toEqual([]);
  });

  it("cancel under a held row lock is 503", { timeout: HELD_LOCK_TEST_TIMEOUT_MS }, async () => {
    const appointment = await booked();
    const cappedApp = await makeApp(SHORT_LOCK_WAIT);
    const held = await holdForUpdate("appointment", appointment.id);
    const giveUp = setTimeout(() => void held.release(), GIVE_UP_MS);
    try {
      const started = performance.now();
      const res = await cancel(appointment.id, "busy", RILEY_ID, cappedApp);
      const waitedMs = performance.now() - started;
      expect(res.statusCode).toBe(503);
      expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
      expect(res.json<Problem>().code).toBe("RESOURCE_BUSY");
      expect(["1", "2"]).toContain(res.headers["retry-after"]);
      expect(waitedMs).toBeGreaterThanOrEqual(SHORT_LOCK_WAIT_MS);
    } finally {
      clearTimeout(giveUp);
      await held.release();
    }
    expect(await statusOf(appointment.id)).toBe("confirmed");
    expect(await cancellationRows(appointment.id)).toEqual([]);
  });

  it("cancel takes neither the vehicle row lock nor the dealership lock", async () => {
    const appointment = await booked();
    const cappedApp = await makeApp(SHORT_LOCK_WAIT);
    const holder = await t.owner.pool.connect();
    const [namespace, key] = dealershipLockKey(RIVERSIDE_ID);
    try {
      await holder.query("begin");
      await holder.query("select id from vehicle where id = $1 for update", [
        appointment.vehicleId,
      ]);
      await holder.query("select pg_advisory_xact_lock($1, $2)", [namespace, key]);
      const res = await cancel(appointment.id, "no locks", RILEY_ID, cappedApp);
      expect(res.statusCode).toBe(200);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await statusOf(appointment.id)).toBe("cancelled");
  });

  it("a cancel waiting on the row sees the winner's cancel and answers 200 once", async () => {
    const appointment = await booked();
    const patientApp = await makeApp(PATIENT);
    const holder = await t.owner.pool.connect();
    let committed = false;
    try {
      await holder.query("begin");
      await holder.query("update appointment set status = 'cancelled' where id = $1", [
        appointment.id,
      ]);
      const pending = cancel(appointment.id, "late", RILEY_ID, patientApp);
      await waitUntilSomeLockWaits();
      await holder.query("commit");
      committed = true;
      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(res.json<AppointmentBody>().status).toBe("cancelled");
    } finally {
      if (!committed) await holder.query("rollback");
      holder.release();
    }
    expect(await cancellationRows(appointment.id)).toEqual([]);
    expect(await cancelAudits(appointment.id)).toEqual([]);
  });

  it("an empty reason is 400", async () => {
    const appointment = await booked();
    const res = await cancel(appointment.id, "   ");
    expect(res.statusCode).toBe(400);
    expect(res.json<Problem>().code).toBe("VALIDATION_FAILED");
    expect(await statusOf(appointment.id)).toBe("confirmed");
  });
});

describe("GET /api/appointments/:id", () => {
  it("returns the appointment to staff with access", async () => {
    const appointment = await booked();
    const res = await getDetail(appointment.id, SAM_ID);
    expect(res.statusCode).toBe(200);
    expect(res.json<AppointmentBody>()).toEqual(appointment);
  });

  it("detail of a booking at another dealership is 404", async () => {
    const appointment = await booked({ dealershipId: HILLTOP_ID });
    const res = await getDetail(appointment.id, SAM_ID);
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(res.json<Problem>()).toMatchObject({
      code: "NOT_FOUND",
      detail: "Appointment not found",
    });
  });

  it("detail of a missing booking is 404", async () => {
    const res = await getDetail(randomUUID());
    expect(res.statusCode).toBe(404);
    expect(res.json<Problem>().detail).toBe("Appointment not found");
  });
});

describe("GET /api/appointments?dealershipId&date", () => {
  it("day board lists bays, technicians and the day's appointments in local time", async () => {
    clock.set("2027-01-12T20:00:00Z");
    const district7 = { dealershipId: DISTRICT_7_ID };
    const early = await booked({ ...district7, localStart: `${WEDNESDAY}T09:00` }, LINH_ID);
    const pairA = await booked({ ...district7, localStart: `${WEDNESDAY}T15:00` }, LINH_ID);
    const pairB = await booked({ ...district7, localStart: `${WEDNESDAY}T15:00` }, LINH_ID);
    const cancelled = await booked({ ...district7, localStart: `${WEDNESDAY}T11:00` }, LINH_ID);
    const nextDay = await booked({ ...district7, localStart: `${THURSDAY}T09:00` }, LINH_ID);
    expect((await cancel(cancelled.id, "changed plans", LINH_ID)).statusCode).toBe(200);
    await shiftAppointment(early.id, `${WEDNESDAY}T06:30`, "Asia/Ho_Chi_Minh");
    await shiftAppointment(nextDay.id, `${THURSDAY}T06:30`, "Asia/Ho_Chi_Minh");

    const res = await getBoard(DISTRICT_7_ID, WEDNESDAY, LINH_ID);
    expect(res.statusCode).toBe(200);
    const board = res.json<DayBoardBody>();
    expect(board.dealershipId).toBe(DISTRICT_7_ID);
    expect(board.date).toBe(WEDNESDAY);
    expect(board.timeZone).toBe("Asia/Ho_Chi_Minh");
    expect(board.bays).toEqual([
      { id: ids.bays.district7Lift1, name: "Lift 1" },
      { id: ids.bays.district7Lift2, name: "Lift 2" },
    ]);
    expect(board.technicians).toEqual([
      { id: ids.technicians.hoa, displayName: "Hoa" },
      { id: ids.technicians.minh, displayName: "Minh" },
    ]);
    const lift1First = [pairA, pairB].sort((a, b) => a.bay.name.localeCompare(b.bay.name));
    expect(board.appointments.map((a) => a.id)).toEqual([
      early.id,
      cancelled.id,
      ...lift1First.map((a) => a.id),
    ]);
    expect(board.appointments.map((a) => [a.localStart, a.localEnd, a.status])).toEqual([
      [`${WEDNESDAY}T06:30`, `${WEDNESDAY}T07:15`, "confirmed"],
      [`${WEDNESDAY}T11:00`, `${WEDNESDAY}T11:45`, "cancelled"],
      [`${WEDNESDAY}T15:00`, `${WEDNESDAY}T15:45`, "confirmed"],
      [`${WEDNESDAY}T15:00`, `${WEDNESDAY}T15:45`, "confirmed"],
    ]);
    expect(board.appointments[0].startsAt).toBe("2027-01-12T23:30:00Z");
    expect(board.appointments.map((a) => a.bay.name).slice(2)).toEqual(["Lift 1", "Lift 2"]);
    expect(board.appointments[3]).toEqual(lift1First[1]);

    const nextBoard = (await getBoard(DISTRICT_7_ID, THURSDAY, LINH_ID)).json<DayBoardBody>();
    expect(nextBoard.appointments.map((a) => a.id)).toEqual([nextDay.id]);
    expect(nextBoard.appointments[0].startsAt).toBe("2027-01-13T23:30:00Z");
  });

  it("day board on the autumn clock change covers 25 hours and shows local start and end", async () => {
    const made = [];
    for (const time of ["09:00", "10:00", "11:00", "13:00", "14:00"]) {
      made.push(await booked({ localStart: `${WEDNESDAY}T${time}` }));
    }
    const [beforeDay, firstHour, repeatedHour, lastHour, afterDay] = made;
    await moveAppointmentToInstant(beforeDay.id, "2027-10-30T22:30:00Z");
    await moveAppointmentToInstant(firstHour.id, "2027-10-30T23:30:00Z");
    await moveAppointmentToInstant(repeatedHour.id, "2027-10-31T00:30:00Z");
    await moveAppointmentToInstant(lastHour.id, "2027-10-31T23:30:00Z");
    await moveAppointmentToInstant(afterDay.id, "2027-11-01T00:15:00Z");

    const res = await getBoard(RIVERSIDE_ID, "2027-10-31");
    expect(res.statusCode).toBe(200);
    const board = res.json<DayBoardBody>();
    expect(board.timeZone).toBe("Europe/London");
    expect(board.appointments.map((a) => a.id)).toEqual([
      firstHour.id,
      repeatedHour.id,
      lastHour.id,
    ]);
    expect(board.appointments.map((a) => [a.localStart, a.localEnd, a.startsAt])).toEqual([
      ["2027-10-31T00:30", "2027-10-31T01:15", "2027-10-30T23:30:00Z"],
      ["2027-10-31T01:30", "2027-10-31T01:15", "2027-10-31T00:30:00Z"],
      ["2027-10-31T23:30", "2027-11-01T00:15", "2027-10-31T23:30:00Z"],
    ]);

    const dayBefore = (await getBoard(RIVERSIDE_ID, "2027-10-30")).json<DayBoardBody>();
    expect(dayBefore.appointments.map((a) => [a.id, a.localStart])).toEqual([
      [beforeDay.id, "2027-10-30T23:30"],
    ]);
    const dayAfter = (await getBoard(RIVERSIDE_ID, "2027-11-01")).json<DayBoardBody>();
    expect(dayAfter.appointments.map((a) => [a.id, a.localStart])).toEqual([
      [afterDay.id, "2027-11-01T00:15"],
    ]);
  });

  it("day board of a dealership the staff cannot see is 404", async () => {
    await booked({ dealershipId: HILLTOP_ID });
    const res = await getBoard(HILLTOP_ID, WEDNESDAY, SAM_ID);
    expect(res.statusCode).toBe(404);
    expect(res.json<Problem>().detail).toBe("Dealership not found");
  });

  it("day board without a date is 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/appointments?dealershipId=${RIVERSIDE_ID}`,
      headers: { "x-dev-staff-id": RILEY_ID },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<Problem>().code).toBe("VALIDATION_FAILED");
  });
});
