import { randomUUID } from "node:crypto";
import type { Appointment, CreateAppointmentRequest, Problem } from "@app/contract";
import { sql, type Kysely, type RawBuilder } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, expect } from "vitest";
import { book, type BookDeps, type BookResult } from "../../src/booking/book.js";
import { cancel, type CancelResult } from "../../src/booking/cancel.js";
import { freeStarts } from "../../src/booking/day-model.js";
import { loadDayResources } from "../../src/booking/day-repo.js";
import { Deadline } from "../../src/booking/deadline.js";
import { dealershipLockKey, takeDealershipLock } from "../../src/booking/locks.js";
import { loadConfig, type Config } from "../../src/config.js";
import { createDb } from "../../src/db/kysely.js";
import { createPool } from "../../src/db/pool.js";
import { LIVE_STATUSES, type Database } from "../../src/db/schema.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
import { HILLTOP_ID, RILEY_ID, RIVERSIDE_ID, SEED_IDS } from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { testClock } from "../../src/time/clock.js";
import { countDeadlockRetries } from "./deadlock-retries.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "./postgres.js";

declare module "vitest" {
  interface TaskMeta {
    race?: Record<string, number | number[]>;
  }
}

export const NOW = "2027-01-13T07:00:00Z";
export const WEDNESDAY = "2027-01-13";
export const THURSDAY = "2027-01-14";
export const SATURDAY = "2027-01-16";
export const REPETITIONS = 20;
export const RACERS = 20;
export const RACE_POOL_MAX = 30;
export const STARVED_POOL_MAX = 2;
export const RACE_LIMIT_MS = 30_000;
export const RACE_TIMEOUT_MS = 180_000;
export const STAGGER_STEP_MS = 20;

export const ids = SEED_IDS;
export const BEN = ids.technicians.ben;
export const BEN_ABSENCE = {
  technicianId: BEN,
  startsAt: `${SATURDAY}T09:00:00Z`,
  endsAt: `${SATURDAY}T10:00:00Z`,
};

export const riley: StaffMember = {
  id: RILEY_ID,
  dealerGroupId: ids.dealerGroups.northfield,
  displayName: "Riley",
  dealershipIds: [RIVERSIDE_ID, HILLTOP_ID],
};

export const clock = testClock(NOW);

export function configWith(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    ...overrides,
  });
}

export const raceConfig = configWith({
  BOOKING_DEADLINE_MS: String(RACE_LIMIT_MS),
  LOCK_WAIT_MS: String(RACE_LIMIT_MS),
});

let t: TestDatabase;

export function useRaceDatabase(): void {
  beforeAll(async () => {
    t = await startTestDatabase();
  });
  afterAll(() => stopTestDatabase(t));
}

export function ownerDb(): Kysely<Database> {
  return t.owner.db;
}

let serial = 0;

export function nextSerial(): string {
  serial += 1;
  return String(serial).padStart(8, "0");
}

export function newVin(): string {
  return `WVWZZZ1KZ${nextSerial()}`;
}

export function bookingRequest(
  overrides: Partial<CreateAppointmentRequest> = {},
  vin: string = newVin(),
): CreateAppointmentRequest {
  const n = nextSerial();
  return {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId: ids.serviceTypes.oil,
    localStart: `${WEDNESDAY}T10:00`,
    vehicle: { identifiers: [{ type: "vin", value: vin }] },
    contact: { name: `Racer ${n}`, email: `racer.${n}@example.test` },
    ...overrides,
  };
}

export function saturdayRequest(): CreateAppointmentRequest {
  return bookingRequest({ localStart: `${SATURDAY}T09:00` });
}

export interface SlotProblem extends Problem {
  reason?: string;
  alternatives?: unknown[];
}

export function appointmentOf(result: BookResult): Appointment {
  if (result.status !== 201) throw new Error(`expected 201, got ${String(result.status)}`);
  return result.body;
}

export function problemOf(result: BookResult): SlotProblem {
  return result.body as SlotProblem;
}

export function isSlotRefusal(result: BookResult): boolean {
  return result.status === 409 && problemOf(result).code === "SLOT_UNAVAILABLE";
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function freshDay(): Promise<void> {
  await resetDatabase(t.owner.db);
  await seed(t.owner.db, Temporal.Instant.from(NOW));
}

export async function deadlockCount(): Promise<number> {
  const { rows } = await sql<{ deadlocks: string }>`
    select deadlocks::text as deadlocks from pg_stat_database where datname = current_database()
  `.execute(t.owner.db);
  const [row] = rows;
  return Number(row.deadlocks);
}

export async function appSessionsClosed(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const { rows } = await sql<{ n: string }>`
      select count(*)::text as n from pg_stat_activity where usename = 'app'
    `.execute(t.owner.db);
    const [row] = rows;
    if (row.n === "0") return;
    await sleep(10);
  }
  throw new Error("app sessions never closed, their statistics are not flushed");
}

export async function warm(pool: pg.Pool, size: number): Promise<void> {
  const clients = await Promise.all(Array.from({ length: size }, () => pool.connect()));
  for (const client of clients) client.release();
}

export interface Race {
  db: Kysely<Database>;
  results: BookResult[];
  slowestMs: number;
}

export async function withRace(
  poolMax: number,
  body: (race: Race) => Promise<void>,
): Promise<{ slowestMs: number }> {
  const before = await deadlockCount();
  const deadlockRetries = countDeadlockRetries();
  const pool = createPool(t.app.url, { max: poolMax, connectionTimeoutMillis: RACE_LIMIT_MS });
  const race: Race = { db: createDb(pool), results: [], slowestMs: 0 };
  try {
    await warm(pool, poolMax);
    await body(race);
  } finally {
    deadlockRetries.restore();
    await race.db.destroy();
    await appSessionsClosed();
  }
  expect(deadlockRetries.count(), "bookings retried after a deadlock").toBe(0);
  expect((await deadlockCount()) - before).toBe(0);
  return { slowestMs: Math.round(race.slowestMs) };
}

export function depsFor(race: Race, config: Config): BookDeps {
  return { db: race.db, clock, config, random: () => Math.random() };
}

export async function bookOn(
  race: Race,
  request: CreateAppointmentRequest,
  options: { key?: string; config?: Config } = {},
): Promise<BookResult> {
  const started = performance.now();
  const result = await book(depsFor(race, options.config ?? raceConfig), {
    staff: riley,
    idempotencyKey: options.key ?? randomUUID(),
    request,
    requestId: randomUUID(),
  });
  race.slowestMs = Math.max(race.slowestMs, performance.now() - started);
  race.results.push(result);
  return result;
}

export function cancelOn(race: Race, appointmentId: string): Promise<CancelResult> {
  return cancel(depsFor(race, raceConfig), {
    staff: riley,
    appointmentId,
    reason: "Customer called",
    requestId: randomUUID(),
  });
}

export async function fill(race: Race, request: () => CreateAppointmentRequest, k: number) {
  const booked: Appointment[] = [];
  for (let i = 0; i < k; i++) booked.push(appointmentOf(await bookOn(race, request())));
  return booked;
}

export type BlockOutcome = { kind: "inserted"; id: string } | { kind: "refused" };

export interface Block {
  technicianId: string;
  startsAt: string;
  endsAt: string;
}

export async function insertBlock(
  db: Kysely<Database>,
  block: Block,
  whileLocked: () => Promise<void> = () => Promise.resolve(),
): Promise<BlockOutcome> {
  const trx = await db.startTransaction().setIsolationLevel("read committed").execute();
  try {
    const deadline = new Deadline(
      () => performance.now(),
      raceConfig.bookingDeadlineMs,
      raceConfig.lockWaitMs,
    );
    await takeDealershipLock(trx, RIVERSIDE_ID, deadline);
    await whileLocked();
    const overlapping = await trx
      .selectFrom("appointment")
      .select("id")
      .where("technician_id", "=", block.technicianId)
      .where("status", "in", LIVE_STATUSES)
      .where("starts_at", "<", block.endsAt)
      .where("ends_at", ">", block.startsAt)
      .limit(1)
      .executeTakeFirst();
    if (overlapping !== undefined) {
      await trx.rollback().execute();
      return { kind: "refused" };
    }
    const row = await trx
      .insertInto("blocked_time")
      .values({
        dealership_id: RIVERSIDE_ID,
        kind: "technician_absence",
        technician_id: block.technicianId,
        starts_at: block.startsAt,
        ends_at: block.endsAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await trx.commit().execute();
    return { kind: "inserted", id: row.id };
  } catch (err) {
    if (!trx.isCommitted && !trx.isRolledBack) await trx.rollback().execute();
    throw err;
  }
}

export async function capacityAt(
  serviceTypeId: string,
  date: string,
  time: string,
): Promise<number> {
  const [capacity] = await capacitiesAt(serviceTypeId, date, [time]);
  return capacity;
}

export async function capacitiesAt(
  serviceTypeId: string,
  date: string,
  times: string[],
): Promise<number[]> {
  const plainDate = Temporal.PlainDate.from(date);
  const day = await loadDayResources(t.owner.db, {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId,
    date: plainDate,
  });
  if (day === null) throw new Error("service not offered");
  const now = clock.now();
  const timeZone = day.dealership.timeZone;
  const starts = freeStarts({
    date: plainDate,
    timeZone,
    hours: day.hours,
    slotMinutes: day.dealership.slotMinutes,
    durationMinutes: day.serviceType.durationMinutes,
    res: day.res,
    earliest: now.round({ smallestUnit: "minute", roundingMode: "floor" }),
    latestDate: now
      .toZonedDateTimeISO(timeZone)
      .toPlainDate()
      .add({ days: day.dealership.horizonDays }),
  });
  return times.map((time) => starts.find((start) => start.localTime === time)?.capacity ?? 0);
}

export async function saturdayTechnicians(): Promise<string[]> {
  const day = await loadDayResources(t.owner.db, {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId: ids.serviceTypes.oil,
    date: Temporal.PlainDate.from(SATURDAY),
  });
  return day?.res.technicians.map((technician) => technician.id) ?? [];
}

export interface Overlap {
  resource: string;
  first: string;
  second: string;
}

export async function liveOverlaps(): Promise<Overlap[]> {
  const { rows } = await sql<Overlap>`
    select r.resource, a.id::text as first, b.id::text as second
    from appointment a
    join appointment b
      on a.id < b.id
     and tstzrange(a.starts_at, a.ends_at) && tstzrange(b.starts_at, b.ends_at)
    cross join lateral (
      values ('bay', a.bay_id = b.bay_id),
             ('technician', a.technician_id = b.technician_id),
             ('vehicle', a.vehicle_id = b.vehicle_id)
    ) as r (resource, same)
    where r.same
      and a.status in ('confirmed', 'arrived', 'completed')
      and b.status in ('confirmed', 'arrived', 'completed')
  `.execute(t.owner.db);
  return rows;
}

export async function countOf(query: RawBuilder<{ n: string }>): Promise<number> {
  const { rows } = await query.execute(t.owner.db);
  const [row] = rows;
  return Number(row.n);
}

export function benBlocksOverWindow(): Promise<number> {
  return countOf(sql<{ n: string }>`
    select count(*)::text as n from blocked_time
    where technician_id = ${BEN}
      and tstzrange(starts_at, ends_at) && tstzrange(${BEN_ABSENCE.startsAt}::timestamptz, ${BEN_ABSENCE.endsAt}::timestamptz)
  `);
}

export function liveBenBookingsOverWindow(): Promise<number> {
  return countOf(sql<{ n: string }>`
    select count(*)::text as n from appointment
    where technician_id = ${BEN}
      and status in ('confirmed', 'arrived', 'completed')
      and tstzrange(starts_at, ends_at) && tstzrange(${BEN_ABSENCE.startsAt}::timestamptz, ${BEN_ABSENCE.endsAt}::timestamptz)
  `);
}

export function appointmentRows(): Promise<number> {
  return countOf(sql<{ n: string }>`select count(*)::text as n from appointment`);
}

export async function waitForLockWaits(query: RawBuilder<{ n: string }>, n: number) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if ((await countOf(query)) >= n) return;
    await sleep(10);
  }
  throw new Error("expected lock wait never appeared in pg_locks");
}

export function dealershipLockWaiters(): RawBuilder<{ n: string }> {
  const [namespace, key] = dealershipLockKey(RIVERSIDE_ID);
  return sql<{ n: string }>`
    select count(*)::text as n from pg_locks
    where locktype = 'advisory' and objsubid = 2 and not granted
      and classid::bigint = ${namespace} and (objid::bigint::bit(32)::int) = ${key}
  `;
}

export function rowLockWaiters(): RawBuilder<{ n: string }> {
  return sql<{ n: string }>`
    select count(*)::text as n from pg_locks where locktype = 'transactionid' and not granted
  `;
}

export interface HeldLock {
  release(): Promise<void>;
}

export async function holdDealershipLock(db: Kysely<Database>): Promise<HeldLock> {
  const trx = await db.startTransaction().execute();
  const [namespace, key] = dealershipLockKey(RIVERSIDE_ID);
  await sql`select pg_advisory_xact_lock(${namespace}, ${key})`.execute(trx);
  return {
    async release() {
      if (!trx.isCommitted) await trx.commit().execute();
    },
  };
}
