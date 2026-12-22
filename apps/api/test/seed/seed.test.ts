import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { Kysely, PostgresDialect, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { Database } from "../../src/db/schema.js";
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
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;

const FRIDAY_IN_WINTER = Temporal.Instant.from("2026-12-18T10:00:00Z");
const FRIDAY_JUST_AFTER_MIDNIGHT_IN_LONDON = Temporal.Instant.from("2026-07-02T23:30:00Z");

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

beforeEach(async () => {
  await resetDatabase(t.owner.db);
});

async function count(table: string): Promise<number> {
  const result = await sql<{ n: string }>`select count(*) as n from ${sql.table(table)}`.execute(
    t.owner.db,
  );
  return Number(result.rows[0]?.n);
}

async function blockedTimes(): Promise<
  { kind: string; dealership_id: string; starts_at: string; ends_at: string }[]
> {
  const result = await sql<{
    kind: string;
    dealership_id: string;
    starts_at: string;
    ends_at: string;
  }>`
    select kind, dealership_id,
      to_char(starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') as starts_at,
      to_char(ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI"Z"') as ends_at
    from blocked_time order by starts_at, kind
  `.execute(t.owner.db);
  return result.rows;
}

describe("seed", () => {
  it("seed is repeatable", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    expect({
      dealer_group: await count("dealer_group"),
      dealership: await count("dealership"),
      bay: await count("bay"),
      technician: await count("technician"),
      staff_member: await count("staff_member"),
      blocked_time: await count("blocked_time"),
      service_type: await count("service_type"),
      dealership_service_type: await count("dealership_service_type"),
      opening_hours: await count("opening_hours"),
      technician_shift: await count("technician_shift"),
      qualification: await count("qualification"),
      staff_dealership: await count("staff_dealership"),
    }).toEqual({
      dealer_group: 2,
      dealership: 3,
      bay: 8,
      technician: 8,
      staff_member: 3,
      blocked_time: 3,
      service_type: 3,
      dealership_service_type: 7,
      opening_hours: 18,
      technician_shift: 44,
      qualification: 9,
      staff_dealership: 4,
    });
  });

  it("returns the fixed ids", async () => {
    expect(await seed(t.owner.db, FRIDAY_IN_WINTER)).toEqual(SEED_IDS);
  });

  it("ready reflects migrations", async () => {
    const app = await buildApp({
      config: loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: "postgres://x",
        REQUEST_HASH_SECRET: "test-secret",
      }),
      db: t.app.db,
      clock: testClock("2026-12-18T10:00:00Z"),
      random: () => 0.1,
      staffDirectory: createStaffDirectory(t.app.db),
      logStream: new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    });
    const newest = await sql<{ name: string; timestamp: string }>`
      select name, timestamp from kysely_migration order by name desc limit 1
    `.execute(t.owner.db);
    const row = newest.rows.at(0);
    if (row === undefined) throw new Error("no migration recorded");
    try {
      const ready = await app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(200);
      await sql`delete from kysely_migration where name = ${row.name}`.execute(t.owner.db);
      const behind = await app.inject({ method: "GET", url: "/ready" });
      expect(behind.statusCode).toBe(503);
      expect(behind.json()).toMatchObject({ status: "not_ready" });
    } finally {
      await sql`
        insert into kysely_migration (name, timestamp) values (${row.name}, ${row.timestamp})
        on conflict do nothing
      `.execute(t.owner.db);
      await app.close();
    }
  });

  it("seed after a booking keeps the booking", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    const vehicleId = randomUUID();
    await t.owner.db
      .insertInto("vehicle")
      .values({ id: vehicleId, dealer_group_id: SEED_IDS.dealerGroups.northfield })
      .execute();
    const appointmentId = randomUUID();
    await t.owner.db
      .insertInto("appointment")
      .values({
        id: appointmentId,
        dealer_group_id: SEED_IDS.dealerGroups.northfield,
        dealership_id: RIVERSIDE_ID,
        service_type_id: SEED_IDS.serviceTypes.oil,
        vehicle_id: vehicleId,
        bay_id: SEED_IDS.bays.riversideLift1,
        technician_id: SEED_IDS.technicians.dev,
        local_start: "2026-12-21T10:00",
        time_zone: "Europe/London",
        starts_at: "2026-12-21T10:00:00Z",
        ends_at: "2026-12-21T10:45:00Z",
        status: "confirmed",
        channel: "staff",
        created_by_staff_id: RILEY_ID,
      })
      .execute();
    const appointmentBefore = await t.owner.db.selectFrom("appointment").selectAll().execute();
    const blockedBefore = await t.owner.db
      .selectFrom("blocked_time")
      .selectAll()
      .orderBy("id")
      .execute();

    await seed(t.owner.db, FRIDAY_IN_WINTER.add({ hours: 24 * 7 }));

    expect(await t.owner.db.selectFrom("appointment").selectAll().execute()).toEqual(
      appointmentBefore,
    );
    expect(appointmentBefore.map((a) => a.id)).toEqual([appointmentId]);
    expect(await t.owner.db.selectFrom("blocked_time").selectAll().orderBy("id").execute()).toEqual(
      blockedBefore,
    );
  });

  it("a dealership that already has blocked time gets none seeded", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    await t.owner.db
      .deleteFrom("blocked_time")
      .where("id", "=", SEED_IDS.blockedTimes.hilltopClosure)
      .execute();
    const ownClosure = randomUUID();
    await t.owner.db
      .insertInto("blocked_time")
      .values({
        id: ownClosure,
        dealership_id: HILLTOP_ID,
        kind: "closure",
        starts_at: "2027-01-04T00:00:00Z",
        ends_at: "2027-01-05T00:00:00Z",
      })
      .execute();
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    const hilltop = await t.owner.db
      .selectFrom("blocked_time")
      .select("id")
      .where("dealership_id", "=", HILLTOP_ID)
      .execute();
    expect(hilltop.map((row) => row.id)).toEqual([ownClosure]);
  });

  it("alignment has capacity one", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    const qualified = await sql<{ n: string }>`
      select count(*) as n
      from qualification q
      join skill s on s.id = q.skill_id
      join technician t on t.id = q.technician_id
      where s.code = 'alignment' and t.dealership_id = ${RIVERSIDE_ID}
    `.execute(t.owner.db);
    const bays = await sql<{ n: string }>`
      select count(*) as n
      from bay b
      join bay_type bt on bt.id = b.bay_type_id
      where bt.code = 'alignment' and b.dealership_id = ${RIVERSIDE_ID}
    `.execute(t.owner.db);
    expect(Number(qualified.rows[0]?.n)).toBe(1);
    expect(Number(bays.rows[0]?.n)).toBe(1);
  });

  it("blocked time lands on the next weekdays in the dealership zone", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    expect(await blockedTimes()).toEqual([
      {
        kind: "bay_outage",
        dealership_id: RIVERSIDE_ID,
        starts_at: "2026-12-21T08:00Z",
        ends_at: "2026-12-21T12:00Z",
      },
      {
        kind: "closure",
        dealership_id: HILLTOP_ID,
        starts_at: "2026-12-22T00:00Z",
        ends_at: "2026-12-23T00:00Z",
      },
      {
        kind: "technician_absence",
        dealership_id: RIVERSIDE_ID,
        starts_at: "2026-12-22T13:00Z",
        ends_at: "2026-12-22T17:00Z",
      },
    ]);
  });

  it("blocked time follows local time in summer and the local date near midnight", async () => {
    await seed(t.owner.db, FRIDAY_JUST_AFTER_MIDNIGHT_IN_LONDON);
    expect(await blockedTimes()).toEqual([
      {
        kind: "bay_outage",
        dealership_id: RIVERSIDE_ID,
        starts_at: "2026-07-06T07:00Z",
        ends_at: "2026-07-06T11:00Z",
      },
      {
        kind: "closure",
        dealership_id: HILLTOP_ID,
        starts_at: "2026-07-06T23:00Z",
        ends_at: "2026-07-07T23:00Z",
      },
      {
        kind: "technician_absence",
        dealership_id: RIVERSIDE_ID,
        starts_at: "2026-07-07T12:00Z",
        ends_at: "2026-07-07T16:00Z",
      },
    ]);
  });

  it("Ben's absence falls inside one of his weekday shifts whatever day the seed runs", async () => {
    const mondayMorning = Temporal.Instant.from("2026-12-14T10:00:00Z");
    const placements: { seededOn: number; absentOn: number; insideShift: boolean }[] = [];
    for (let day = 0; day < 7; day += 1) {
      await resetDatabase(t.owner.db);
      const now = mondayMorning.add({ hours: 24 * day });
      await seed(t.owner.db, now);
      const { rows } = await sql<{ absent_on: number; inside_shift: boolean }>`
        select extract(isodow from b.starts_at at time zone 'Europe/London')::int as absent_on,
          exists (
            select 1 from technician_shift s
            where s.technician_id = b.technician_id
              and s.iso_weekday = extract(isodow from b.starts_at at time zone 'Europe/London')
              and s.starts <= (b.starts_at at time zone 'Europe/London')::time
              and s.ends >= (b.ends_at at time zone 'Europe/London')::time
          ) as inside_shift
        from blocked_time b
        where b.id = ${SEED_IDS.blockedTimes.benAbsence}
      `.execute(t.owner.db);
      const absence = rows.at(0);
      if (absence === undefined) throw new Error("Ben's absence was not seeded");
      placements.push({
        seededOn: now.toZonedDateTimeISO("Europe/London").dayOfWeek,
        absentOn: absence.absent_on,
        insideShift: absence.inside_shift,
      });
    }
    expect(placements).toEqual([
      { seededOn: 1, absentOn: 2, insideShift: true },
      { seededOn: 2, absentOn: 3, insideShift: true },
      { seededOn: 3, absentOn: 4, insideShift: true },
      { seededOn: 4, absentOn: 5, insideShift: true },
      { seededOn: 5, absentOn: 2, insideShift: true },
      { seededOn: 6, absentOn: 2, insideShift: true },
      { seededOn: 7, absentOn: 2, insideShift: true },
    ]);
  });
});

describe("staff directory", () => {
  it("staff directory returns dealership list", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    const directory = createStaffDirectory(t.app.db);
    const riley = await directory.find(RILEY_ID);
    expect(riley).toEqual({
      id: RILEY_ID,
      dealerGroupId: SEED_IDS.dealerGroups.northfield,
      displayName: "Riley",
      dealershipIds: expect.arrayContaining([RIVERSIDE_ID, HILLTOP_ID]) as unknown,
    });
    expect(riley?.dealershipIds).toHaveLength(2);
    expect(await directory.find(randomUUID())).toBeNull();
  });

  it("lists one dealership for single-site staff", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    const directory = createStaffDirectory(t.app.db);
    expect((await directory.find(SAM_ID))?.dealershipIds).toEqual([RIVERSIDE_ID]);
    expect(await directory.find(LINH_ID)).toEqual({
      id: LINH_ID,
      dealerGroupId: SEED_IDS.dealerGroups.saigon,
      displayName: "Linh",
      dealershipIds: [DISTRICT_7_ID],
    });
  });

  it("a staff member cannot be linked to another group's dealership", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    for (const dealerGroupId of [SEED_IDS.dealerGroups.northfield, SEED_IDS.dealerGroups.saigon]) {
      await expect(
        t.owner.db
          .insertInto("staff_dealership")
          .values({
            dealer_group_id: dealerGroupId,
            staff_id: SAM_ID,
            dealership_id: DISTRICT_7_ID,
          })
          .execute(),
      ).rejects.toMatchObject({ code: "23503" });
    }
    expect((await createStaffDirectory(t.app.db).find(SAM_ID))?.dealershipIds).toEqual([
      RIVERSIDE_ID,
    ]);
  });

  it("reads the staff tables once, inside its time-limited transaction", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    const queries: string[] = [];
    const counted = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: t.app.pool }),
      log(event) {
        queries.push(event.query.sql);
      },
    });
    await createStaffDirectory(counted).find(RILEY_ID);
    expect(queries).toEqual([
      "start transaction read only",
      "select set_config('statement_timeout', $1, true)",
      expect.stringContaining('from "staff_member"'),
      "commit",
    ]);
  });
});

describe("reset", () => {
  it("empties every table and keeps the migration history", async () => {
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    const migrations = await count("kysely_migration");
    await resetDatabase(t.owner.db);
    expect(await count("dealer_group")).toBe(0);
    expect(await count("blocked_time")).toBe(0);
    expect(await count("staff_member")).toBe(0);
    expect(await count("kysely_migration")).toBe(migrations);
    await seed(t.owner.db, FRIDAY_IN_WINTER);
    expect(await count("dealership")).toBe(3);
  });
});
