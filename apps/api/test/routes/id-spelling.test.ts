import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { Appointment, Availability, DayBoard, SlotUnavailableProblem } from "@app/contract";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { SEED_IDS } from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { testClock } from "../../src/time/clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2027-01-13T07:00:00Z";
const WEDNESDAY = "2027-01-13";
const NORTHFIELD = SEED_IDS.dealerGroups.northfield;

const DEALERSHIP = "abcdefab-cdef-4abc-8def-abcdefabcdef";
const FORBIDDEN_DEALERSHIP = "fedcbafe-dcba-4fed-8cba-fedcbafedcba";
const SERVICE_TYPE = "abcdefab-cdef-4abc-8def-aaaaaaaaaaaa";
const BAY = "abcdefab-cdef-4abc-8def-bbbbbbbbbbbb";
const TECHNICIAN = "abcdefab-cdef-4abc-8def-cccccccccccc";
const STAFF = "abcdefab-cdef-4abc-8def-dddddddddddd";

function mixedCase(id: string): string {
  return Array.from(id, (c, i) => (i % 2 === 0 ? c.toUpperCase() : c)).join("");
}

const spellings: Array<[name: string, spell: (id: string) => string]> = [
  ["lower case", (id) => id],
  ["upper case", (id) => id.toUpperCase()],
  ["mixed case", mixedCase],
];

let t: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  t = await startTestDatabase();
  app = await buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
      DEV_STAND_IN_AUTH: "true",
    }),
    db: t.app.db,
    clock: testClock(NOW),
    random: () => 0.1,
    staffDirectory: createStaffDirectory(t.app.db),
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
});

afterAll(async () => {
  await app.close();
  await stopTestDatabase(t);
});

async function addLetteredDealership(): Promise<void> {
  const { db } = t.owner;
  await db
    .insertInto("dealership")
    .values(
      [DEALERSHIP, FORBIDDEN_DEALERSHIP].map((id) => ({
        id,
        dealer_group_id: NORTHFIELD,
        name: `Lettered ${id.slice(0, 4)}`,
        time_zone: "Europe/London",
        country_code: "GB",
      })),
    )
    .execute();
  await db
    .insertInto("service_type")
    .values({
      id: SERVICE_TYPE,
      code: "lettered",
      name: "Lettered",
      duration_minutes: 60,
      bay_type_id: SEED_IDS.bayTypes.lift,
      skill_id: SEED_IDS.skills.general,
    })
    .execute();
  await db
    .insertInto("dealership_service_type")
    .values({ dealership_id: DEALERSHIP, service_type_id: SERVICE_TYPE })
    .execute();
  await db
    .insertInto("opening_hours")
    .values({ dealership_id: DEALERSHIP, iso_weekday: 3, opens: "08:00", closes: "18:00" })
    .execute();
  await db
    .insertInto("bay")
    .values({
      id: BAY,
      dealership_id: DEALERSHIP,
      bay_type_id: SEED_IDS.bayTypes.lift,
      name: "Lift",
    })
    .execute();
  await db
    .insertInto("technician")
    .values({ id: TECHNICIAN, dealership_id: DEALERSHIP, display_name: "Lee" })
    .execute();
  await db
    .insertInto("technician_shift")
    .values({ technician_id: TECHNICIAN, iso_weekday: 3, starts: "08:00", ends: "18:00" })
    .execute();
  await db
    .insertInto("qualification")
    .values({
      technician_id: TECHNICIAN,
      skill_id: SEED_IDS.skills.general,
      valid_from: "2020-01-01",
    })
    .execute();
  await db
    .insertInto("staff_member")
    .values({ id: STAFF, dealer_group_id: NORTHFIELD, display_name: "Alex" })
    .execute();
  await db
    .insertInto("staff_dealership")
    .values({ staff_id: STAFF, dealership_id: DEALERSHIP, dealer_group_id: NORTHFIELD })
    .execute();
}

beforeEach(async () => {
  await resetDatabase(t.owner.db);
  await seed(t.owner.db, Temporal.Instant.from(NOW));
  await addLetteredDealership();
});

function get(url: string, staffId: string = STAFF) {
  return app.inject({ method: "GET", url, headers: { "x-dev-staff-id": staffId } });
}

interface Wanted {
  dealershipId: string;
  serviceTypeId: string;
  alternatives?: { count: number; withinDays: number };
}

function bookingBody(wanted: Wanted, plate = "ABC123") {
  return {
    ...wanted,
    localStart: `${WEDNESDAY}T10:00`,
    vehicle: { identifiers: [{ type: "plate", value: plate }] },
    contact: { name: "Letter Case", email: "letter.case@example.test" },
  };
}

function post(body: object, key: string = randomUUID()) {
  return app.inject({
    method: "POST",
    url: "/api/appointments",
    headers: { "x-dev-staff-id": STAFF, "idempotency-key": key },
    payload: body,
  });
}

async function rowCount(table: "appointment" | "idempotency_key"): Promise<number> {
  const row = await t.owner.db
    .selectFrom(table)
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

const lettered: Wanted = { dealershipId: DEALERSHIP, serviceTypeId: SERVICE_TYPE };

describe.each(spellings)("ids sent in %s", (_name, spell) => {
  const spelled: Wanted = {
    dealershipId: spell(DEALERSHIP),
    serviceTypeId: spell(SERVICE_TYPE),
  };

  it("list the service types", async () => {
    const res = await get(`/api/dealerships/${spell(DEALERSHIP)}/service-types`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([{ id: SERVICE_TYPE }]);
  });

  it("show availability with ids as the database spells them", async () => {
    const res = await get(
      `/api/dealerships/${spelled.dealershipId}/availability?serviceTypeId=${spelled.serviceTypeId}&date=${WEDNESDAY}`,
    );
    expect(res.statusCode).toBe(200);
    const body = Availability.parse(res.json());
    expect(body).toMatchObject(lettered);
    expect(body.starts.length).toBeGreaterThan(0);
  });

  it("book, read, list and cancel an appointment", async () => {
    const res = await post(bookingBody(spelled));
    expect(res.statusCode).toBe(201);
    const booked = Appointment.parse(res.json());
    expect(booked).toMatchObject(lettered);
    expect(booked.id).toMatch(/[a-f]/);

    const detail = await get(`/api/appointments/${spell(booked.id)}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual(booked);

    const board = await get(
      `/api/appointments?dealershipId=${spelled.dealershipId}&date=${WEDNESDAY}`,
    );
    expect(board.statusCode).toBe(200);
    expect(DayBoard.parse(board.json())).toMatchObject({
      dealershipId: DEALERSHIP,
      appointments: [{ id: booked.id }],
    });

    const cancelled = await app.inject({
      method: "POST",
      url: `/api/appointments/${spell(booked.id)}/cancel`,
      headers: { "x-dev-staff-id": STAFF },
      payload: { reason: "Letter case" },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toEqual({ ...booked, status: "cancelled" });
  });

  it("refuse a taken slot with alternatives", async () => {
    expect((await post(bookingBody(lettered, "FIRST1"))).statusCode).toBe(201);
    const res = await post(
      bookingBody({ ...spelled, alternatives: { count: 3, withinDays: 0 } }, "SECOND2"),
    );
    expect(res.statusCode).toBe(409);
    expect(SlotUnavailableProblem.parse(res.json()).alternatives).toHaveLength(3);
  });

  it("identify the staff member", async () => {
    const res = await get("/api/dealerships", spell(STAFF));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([{ id: DEALERSHIP }]);
  });

  it("still answer 404 for a dealership the staff member may not use", async () => {
    const forbidden = spell(FORBIDDEN_DEALERSHIP);
    const answers = [
      await get(`/api/dealerships/${forbidden}/service-types`),
      await get(
        `/api/dealerships/${forbidden}/availability?serviceTypeId=${SERVICE_TYPE}&date=${WEDNESDAY}`,
      ),
      await get(`/api/appointments?dealershipId=${forbidden}&date=${WEDNESDAY}`),
      await post(bookingBody({ ...lettered, dealershipId: forbidden })),
    ];
    expect(answers.map((res) => res.statusCode)).toEqual([404, 404, 404, 404]);
  });

  it("replay the booking made under the same key in lower case", async () => {
    const key = randomUUID();
    const first = await post(bookingBody(lettered), key);
    const second = await post(bookingBody(spelled), key);
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(second.headers["idempotency-replayed"]).toBe("true");
    expect(second.body).toBe(first.body);
    expect(await rowCount("appointment")).toBe(1);
    expect(await rowCount("idempotency_key")).toBe(1);
  });
});
