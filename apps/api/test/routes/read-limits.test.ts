import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import {
  Kysely,
  PostgresDialect,
  SelectQueryNode,
  type CompiledQuery,
  type KyselyPlugin,
} from "kysely";
import type pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
} from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import type { Database } from "../../src/db/schema.js";
import {
  DISTRICT_7_ID,
  LINH_ID,
  RILEY_ID,
  RIVERSIDE_ID,
  SEED_IDS,
} from "../../src/seed/fixtures.js";
import { seed } from "../../src/seed/seed.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { testClock } from "../../src/time/clock.js";
import { freezeMonotonicClock, type FrozenMonotonicClock } from "../support/frozen-clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2026-12-18T10:00:00Z";
const MONDAY = "2026-12-21";
const SHORT_LIMIT_MS = 100;
const UNREACHED_LIMIT_MS = 600_000;
const TEST_TIMEOUT_MS = 30_000;
const OIL = SEED_IDS.serviceTypes.oil;
const APPOINTMENT_ID = randomUUID();
const DISTRICT_7_APPOINTMENT_ID = randomUUID();

const paths = {
  dealerships: "/api/dealerships",
  serviceTypes: `/api/dealerships/${RIVERSIDE_ID}/service-types`,
  availability: `/api/dealerships/${RIVERSIDE_ID}/availability?serviceTypeId=${OIL}&date=${MONDAY}`,
  appointment: `/api/appointments/${APPOINTMENT_ID}`,
  dayBoard: `/api/appointments?dealershipId=${RIVERSIDE_ID}&date=${MONDAY}`,
};

let t: TestDatabase;
let pool: pg.Pool;
const apps: FastifyInstance[] = [];

interface SeededBooking {
  id: string;
  dealerGroupId: string;
  dealershipId: string;
  bayId: string;
  technicianId: string;
  staffId: string;
}

async function insertAppointment(booking: SeededBooking): Promise<void> {
  const { id, dealerGroupId, dealershipId, bayId, technicianId, staffId } = booking;
  const vehicleId = randomUUID();
  await t.owner.db
    .insertInto("vehicle")
    .values({ id: vehicleId, dealer_group_id: dealerGroupId })
    .execute();
  await t.owner.db
    .insertInto("appointment")
    .values({
      id,
      dealer_group_id: dealerGroupId,
      dealership_id: dealershipId,
      service_type_id: OIL,
      vehicle_id: vehicleId,
      bay_id: bayId,
      technician_id: technicianId,
      local_start: `${MONDAY}T10:00`,
      time_zone: "Europe/London",
      starts_at: `${MONDAY}T10:00:00Z`,
      ends_at: `${MONDAY}T10:45:00Z`,
      status: "confirmed",
      channel: "staff",
      created_by_staff_id: staffId,
    })
    .execute();
  await t.owner.db
    .insertInto("appointment_details_copy")
    .values({
      appointment_id: id,
      contact_name: "Read Case",
      contact_email: "read.case@example.test",
      contact_phone: null,
    })
    .execute();
}

beforeAll(async () => {
  t = await startTestDatabase();
  await seed(t.owner.db, Temporal.Instant.from(NOW));
  const { dealerGroups, bays, technicians } = SEED_IDS;
  await insertAppointment({
    id: APPOINTMENT_ID,
    dealerGroupId: dealerGroups.northfield,
    dealershipId: RIVERSIDE_ID,
    bayId: bays.riversideLift1,
    technicianId: technicians.dev,
    staffId: RILEY_ID,
  });
  await insertAppointment({
    id: DISTRICT_7_APPOINTMENT_ID,
    dealerGroupId: dealerGroups.saigon,
    dealershipId: DISTRICT_7_ID,
    bayId: bays.district7Lift1,
    technicianId: technicians.hoa,
    staffId: LINH_ID,
  });
  pool = createPool(t.app.url, { max: 1, connectionTimeoutMillis: 60_000 });
});

afterAll(async () => {
  await pool.end();
  await stopTestDatabase(t);
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

interface AppOptions {
  readLimitMs?: number;
  queries?: CompiledQuery[];
  plugin?: KyselyPlugin;
}

async function makeApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    DEV_STAND_IN_AUTH: "true",
  });
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    plugins: options.plugin === undefined ? [] : [options.plugin],
    log({ query }) {
      options.queries?.push(query);
    },
  });
  const app = await buildApp({
    config: { ...config, readLimitMs: options.readLimitMs ?? config.readLimitMs },
    db,
    clock: testClock(NOW),
    random: () => 0.1,
    staffDirectory: createStaffDirectory(t.app.db, UNREACHED_LIMIT_MS),
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
  apps.push(app);
  return app;
}

function get(app: FastifyInstance, url: string) {
  return app.inject({ method: "GET", url, headers: { "x-dev-staff-id": RILEY_ID } });
}

async function lockTable(table: string): Promise<() => Promise<void>> {
  const blocker = await t.owner.pool.connect();
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    await blocker.query("rollback");
    blocker.release();
  };
  onTestFinished(release);
  await blocker.query("begin");
  await blocker.query(`lock table ${table} in access exclusive mode`);
  return release;
}

async function connectionState(): Promise<Record<string, unknown>> {
  const { rows } = await pool.query<Record<string, unknown>>(`
    select pg_backend_pid() as pid, current_setting('statement_timeout') as "limit",
      current_setting('transaction_read_only') as "readOnly"
  `);
  return rows[0];
}

function expectBusy(res: Awaited<ReturnType<typeof get>>): void {
  expect(res.statusCode).toBe(503);
  expect(res.headers["content-type"]).toContain("application/problem+json");
  expect(res.headers["retry-after"]).toBe("1");
  expect(res.json()).toMatchObject({ code: "RESOURCE_BUSY", detail: "Busy, retry shortly" });
}

function onEachRead(act: (read: number) => void): KyselyPlugin {
  let reads = 0;
  return {
    transformQuery({ node }) {
      if (SelectQueryNode.is(node)) {
        reads += 1;
        act(reads);
      }
      return node;
    },
    transformResult: ({ result }) => Promise.resolve(result),
  };
}

function limitsSet(queries: CompiledQuery[]): unknown[] {
  return queries
    .filter((query) => query.sql.includes("statement_timeout"))
    .map((query) => query.parameters[0]);
}

describe("time limit on the routes that only read", { timeout: TEST_TIMEOUT_MS }, () => {
  it.each([
    ["dealerships", paths.dealerships, "dealership"],
    ["service types", paths.serviceTypes, "dealership_service_type"],
    ["availability", paths.availability, "dealership_service_type"],
    ["appointment detail", paths.appointment, "appointment"],
    ["day board", paths.dayBoard, "dealership"],
  ])(
    "%s answers 503 with Retry-After while its table is locked, then recovers",
    async (_route, url, table) => {
      const before = await connectionState();
      const hurried = await makeApp({ readLimitMs: SHORT_LIMIT_MS });
      const patient = await makeApp({ readLimitMs: UNREACHED_LIMIT_MS });
      const release = await lockTable(table);
      expectBusy(await get(hurried, url));
      expect(await connectionState()).toEqual(before);
      await release();
      expect((await get(patient, url)).statusCode).toBe(200);
      expect(await connectionState()).toEqual(before);
    },
  );

  it.each([
    [
      "service types of a dealership without access",
      `/api/dealerships/${DISTRICT_7_ID}/service-types`,
    ],
    [
      "availability of a service type not offered",
      `/api/dealerships/${RIVERSIDE_ID}/availability?serviceTypeId=${randomUUID()}&date=${MONDAY}`,
    ],
    ["an unknown appointment", `/api/appointments/${randomUUID()}`],
    ["an appointment without access", `/api/appointments/${DISTRICT_7_APPOINTMENT_ID}`],
    [
      "the day board of a dealership without access",
      `/api/appointments?dealershipId=${DISTRICT_7_ID}&date=${MONDAY}`,
    ],
  ])("%s still answers 404 and leaves the connection clean", async (_case, url) => {
    const before = await connectionState();
    const res = await get(await makeApp({ readLimitMs: UNREACHED_LIMIT_MS }), url);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: "NOT_FOUND" });
    expect(await connectionState()).toEqual(before);
  });
});

describe("the read limit is a total for the request", { timeout: TEST_TIMEOUT_MS }, () => {
  let monotonic: FrozenMonotonicClock;

  beforeEach(() => {
    monotonic = freezeMonotonicClock();
  });

  afterEach(() => {
    monotonic.restore();
  });

  it.each([
    ["dealerships", paths.dealerships, ["5000"]],
    ["service types", paths.serviceTypes, ["5000"]],
    ["availability", paths.availability, ["5000", "4100", "3200", "2300", "1400", "500"]],
    ["appointment detail", paths.appointment, ["5000"]],
    ["day board", paths.dayBoard, ["5000", "4100", "3200", "2300"]],
  ])("%s gives every statement only what is left of 5 s", async (_route, url, limits) => {
    const queries: CompiledQuery[] = [];
    const app = await makeApp({
      queries,
      plugin: onEachRead((read) => {
        monotonic.set(read * 900);
      }),
    });
    expect((await get(app, url)).statusCode).toBe(200);
    expect(limitsSet(queries)).toEqual(limits);
    const reads = queries.filter((query) => query.sql.startsWith('select "'));
    expect(reads).toHaveLength(limits.length);
  });

  it.each([
    ["availability", "opening_hours", paths.availability, 2],
    ["availability", "bay", paths.availability, 3],
    ["availability", "technician_shift", paths.availability, 4],
    ["availability", "appointment", paths.availability, 5],
    ["availability", "blocked_time", paths.availability, 6],
    ["day board", "appointment_details_copy", paths.dayBoard, 2],
  ])(
    "%s blocked on %s gives up after the time its earlier statements left",
    async (_route, table, url, blockedRead) => {
      let reads = 0;
      const app = await makeApp({
        readLimitMs: UNREACHED_LIMIT_MS,
        plugin: onEachRead((read) => {
          reads = read;
          if (read === blockedRead - 1) monotonic.set(UNREACHED_LIMIT_MS - SHORT_LIMIT_MS);
        }),
      });
      await lockTable(table);
      expectBusy(await get(app, url));
      expect(reads).toBe(blockedRead);
      expect(await connectionState()).toMatchObject({ limit: "0", readOnly: "off" });
    },
  );

  it.each([
    ["availability", paths.availability],
    ["day board", paths.dayBoard],
  ])("%s starts no further statement once the time is used up", async (_route, url) => {
    let reads = 0;
    const app = await makeApp({
      plugin: onEachRead((read) => {
        reads = read;
        monotonic.set(5000);
      }),
    });
    expectBusy(await get(app, url));
    expect(reads).toBe(1);
  });
});
