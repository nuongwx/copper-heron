import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { HILLTOP_ID, RILEY_ID, RIVERSIDE_ID, SAM_ID, SEED_IDS } from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { testClock } from "../../src/time/clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2026-12-18T10:00:00Z";
const MONDAY = "2026-12-21";
const HILLTOP_CLOSED_TUESDAY = "2026-12-22";
const WEDNESDAY = "2026-12-23";
const LAST_DAY_IN_HORIZON = "2027-02-16";

const ids = SEED_IDS;

interface AvailabilityBody {
  dealershipId: string;
  serviceTypeId: string;
  date: string;
  timeZone: string;
  starts: Array<{ localTime: string; capacity: number }>;
}

let t: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

beforeEach(async () => {
  await resetDatabase(t.owner.db);
  await seed(t.owner.db, Temporal.Instant.from(NOW));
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

afterEach(async () => {
  await app.close();
});

function get(url: string, staffId: string = RILEY_ID) {
  return app.inject({ method: "GET", url, headers: { "x-dev-staff-id": staffId } });
}

async function availability(
  dealershipId: string,
  serviceTypeId: string,
  date: string,
  staffId: string = RILEY_ID,
): Promise<AvailabilityBody> {
  const res = await get(
    `/api/dealerships/${dealershipId}/availability?serviceTypeId=${serviceTypeId}&date=${date}`,
    staffId,
  );
  expect(res.statusCode).toBe(200);
  return res.json<AvailabilityBody>();
}

async function setAnaAlignment(validFrom: string, validTo: string | null): Promise<void> {
  await t.owner.db
    .updateTable("qualification")
    .set({ valid_from: validFrom, valid_to: validTo })
    .where("technician_id", "=", ids.technicians.ana)
    .where("skill_id", "=", ids.skills.alignment)
    .execute();
}

async function insertAppointment(
  bayId: string,
  technicianId: string,
  startsAt: string,
  endsAt: string,
  status: "confirmed" | "cancelled",
): Promise<void> {
  const vehicleId = randomUUID();
  await t.owner.db
    .insertInto("vehicle")
    .values({ id: vehicleId, dealer_group_id: ids.dealerGroups.northfield })
    .execute();
  await t.owner.db
    .insertInto("appointment")
    .values({
      dealer_group_id: ids.dealerGroups.northfield,
      dealership_id: RIVERSIDE_ID,
      service_type_id: ids.serviceTypes.alignment,
      vehicle_id: vehicleId,
      bay_id: bayId,
      technician_id: technicianId,
      local_start: startsAt.slice(0, 16),
      time_zone: "Europe/London",
      starts_at: startsAt,
      ends_at: endsAt,
      status,
      channel: "staff",
      created_by_staff_id: RILEY_ID,
    })
    .execute();
}

describe("reference endpoints", () => {
  it("dealerships are the staff member's own", async () => {
    const riley = await get("/api/dealerships");
    expect(riley.statusCode).toBe(200);
    expect(
      riley
        .json<Array<{ id: string }>>()
        .map((d) => d.id)
        .sort(),
    ).toEqual([RIVERSIDE_ID, HILLTOP_ID].sort());
    const sam = await get("/api/dealerships", SAM_ID);
    expect(sam.json()).toEqual([
      {
        id: RIVERSIDE_ID,
        name: "Northfield Riverside",
        timeZone: "Europe/London",
        countryCode: "GB",
        slotMinutes: 15,
      },
    ]);
  });

  it("service types are the offered ones", async () => {
    const hilltop = await get(`/api/dealerships/${HILLTOP_ID}/service-types`);
    expect(hilltop.statusCode).toBe(200);
    expect(
      hilltop
        .json<Array<{ code: string }>>()
        .map((s) => s.code)
        .sort(),
    ).toEqual(["inspection", "oil"]);
    const riverside = await get(`/api/dealerships/${RIVERSIDE_ID}/service-types`);
    expect(
      riverside
        .json<Array<{ code: string }>>()
        .map((s) => s.code)
        .sort(),
    ).toEqual(["alignment", "inspection", "oil"]);
    expect(riverside.json<unknown[]>()).toContainEqual({
      id: ids.serviceTypes.alignment,
      code: "alignment",
      name: "Wheel alignment",
      durationMinutes: 60,
    });
  });

  it("other staff's dealership is 404", async () => {
    for (const url of [
      `/api/dealerships/${HILLTOP_ID}/service-types`,
      `/api/dealerships/${HILLTOP_ID}/availability?serviceTypeId=${ids.serviceTypes.oil}&date=${MONDAY}`,
    ]) {
      const res = await get(url, SAM_ID);
      expect({ url, status: res.statusCode, code: res.json<{ code: string }>().code }).toEqual({
        url,
        status: 404,
        code: "NOT_FOUND",
      });
      expect({ url, rileyStatus: (await get(url, RILEY_ID)).statusCode }).toEqual({
        url,
        rileyStatus: 200,
      });
    }
  });

  it("missing stand-in header is 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/dealerships" });
    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe("AUTH_REQUIRED");
    expect((await get("/api/dealerships")).statusCode).toBe(200);
  });
});

describe("availability", () => {
  it("availability lists alignment with capacity one", async () => {
    const body = await availability(RIVERSIDE_ID, ids.serviceTypes.alignment, MONDAY);
    expect(body).toMatchObject({
      dealershipId: RIVERSIDE_ID,
      serviceTypeId: ids.serviceTypes.alignment,
      date: MONDAY,
      timeZone: "Europe/London",
    });
    expect(body.starts.at(0)?.localTime).toBe("08:00");
    expect(body.starts.at(-1)?.localTime).toBe("15:30");
    expect(body.starts).toHaveLength(31);
    expect(body.starts.every((s) => s.capacity === 1)).toBe(true);
  });

  it("service not offered is 404", async () => {
    const res = await get(
      `/api/dealerships/${HILLTOP_ID}/availability?serviceTypeId=${ids.serviceTypes.alignment}&date=${MONDAY}`,
    );
    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe("NOT_FOUND");
    const offered = await availability(HILLTOP_ID, ids.serviceTypes.oil, MONDAY);
    expect(offered.starts.length).toBeGreaterThan(0);
  });

  it("offered but unstaffed lists no starts", async () => {
    await setAnaAlignment("2020-01-01", "2026-12-01");
    const body = await availability(RIVERSIDE_ID, ids.serviceTypes.alignment, MONDAY);
    expect(body.starts).toEqual([]);
  });

  it("past date returns empty starts", async () => {
    const body = await availability(RIVERSIDE_ID, ids.serviceTypes.oil, "2026-12-17");
    expect(body.starts).toEqual([]);
  });

  it("today starts from now", async () => {
    const body = await availability(RIVERSIDE_ID, ids.serviceTypes.oil, "2026-12-18");
    expect(body.starts.at(0)?.localTime).toBe("10:00");
  });

  it("date beyond horizon returns empty starts", async () => {
    const last = await availability(RIVERSIDE_ID, ids.serviceTypes.oil, LAST_DAY_IN_HORIZON);
    expect(last.starts.length).toBeGreaterThan(0);
    const beyond = await availability(RIVERSIDE_ID, ids.serviceTypes.oil, "2027-02-17");
    expect(beyond.starts).toEqual([]);
  });

  it("closure day returns empty starts", async () => {
    const closed = await availability(HILLTOP_ID, ids.serviceTypes.oil, HILLTOP_CLOSED_TUESDAY);
    expect(closed.starts).toEqual([]);
    const open = await availability(HILLTOP_ID, ids.serviceTypes.oil, WEDNESDAY);
    expect(open.starts.length).toBeGreaterThan(0);
  });

  it("qualification outside its dates is not offered", async () => {
    await setAnaAlignment("2020-01-01", "2026-12-20");
    expect((await availability(RIVERSIDE_ID, ids.serviceTypes.alignment, MONDAY)).starts).toEqual(
      [],
    );
    await setAnaAlignment("2026-12-22", null);
    expect((await availability(RIVERSIDE_ID, ids.serviceTypes.alignment, MONDAY)).starts).toEqual(
      [],
    );
    await setAnaAlignment("2026-12-21", "2026-12-21");
    expect(
      (await availability(RIVERSIDE_ID, ids.serviceTypes.alignment, MONDAY)).starts.length,
    ).toBeGreaterThan(0);
  });

  it("a live booking takes its start and a cancelled one does not", async () => {
    await insertAppointment(
      ids.bays.riversideAlignment1,
      ids.technicians.ana,
      "2026-12-21T09:00:00Z",
      "2026-12-21T10:00:00Z",
      "confirmed",
    );
    await insertAppointment(
      ids.bays.riversideAlignment1,
      ids.technicians.ana,
      "2026-12-21T12:00:00Z",
      "2026-12-21T13:00:00Z",
      "cancelled",
    );
    const times = (await availability(RIVERSIDE_ID, ids.serviceTypes.alignment, MONDAY)).starts.map(
      (s) => s.localTime,
    );
    expect(times.filter((time) => time >= "08:15" && time <= "09:45")).toEqual([]);
    expect(times).toContain("08:00");
    expect(times).toContain("10:00");
    expect(times).toContain("12:00");
  });

  it("an absence that began on an earlier day still blocks", async () => {
    await t.owner.db
      .insertInto("blocked_time")
      .values({
        dealership_id: RIVERSIDE_ID,
        kind: "technician_absence",
        technician_id: ids.technicians.ana,
        starts_at: "2026-12-07T00:00:00Z",
        ends_at: "2026-12-21T12:00:00Z",
      })
      .execute();
    const times = (await availability(RIVERSIDE_ID, ids.serviceTypes.alignment, MONDAY)).starts.map(
      (s) => s.localTime,
    );
    expect(times.at(0)).toBe("12:00");
  });

  it("a malformed date is 400", async () => {
    const res = await get(
      `/api/dealerships/${RIVERSIDE_ID}/availability?serviceTypeId=${ids.serviceTypes.oil}&date=2027-02-30`,
    );
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe("VALIDATION_FAILED");
    expect(res.json<{ errors: unknown }>().errors).toEqual([
      { path: "date", message: "This date does not exist." },
    ]);
    expect(res.body).not.toContain("2027-02-30");
  });
});
