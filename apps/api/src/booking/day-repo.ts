import { sql, type Kysely } from "kysely";
import { parseDbInstant } from "../db/pool.js";
import type { RenewLimit } from "../db/read-within.js";
import { LIVE_STATUSES, type Database } from "../db/schema.js";
import type { DayResources, Interval, OpeningHours } from "./day-model.js";

export interface DayDealership {
  id: string;
  dealerGroupId: string;
  name: string;
  timeZone: string;
  countryCode: string;
  slotMinutes: number;
  horizonDays: number;
}

export interface DayServiceType {
  id: string;
  code: string;
  name: string;
  durationMinutes: number;
  bayTypeId: string;
  skillId: string;
}

export interface DayContext {
  dealership: DayDealership;
  serviceType: DayServiceType;
  hours: OpeningHours | null;
  res: DayResources;
}

interface DayBounds {
  dealershipId: string;
  dayStart: string;
  dayEnd: string;
}

async function findOffered(
  db: Kysely<Database>,
  dealershipId: string,
  serviceTypeId: string,
): Promise<{ dealership: DayDealership; serviceType: DayServiceType } | null> {
  const row = await db
    .selectFrom("dealership as d")
    .innerJoin("dealership_service_type as dst", "dst.dealership_id", "d.id")
    .innerJoin("service_type as st", "st.id", "dst.service_type_id")
    .select([
      "d.id as dealership_id",
      "d.dealer_group_id",
      "d.name as dealership_name",
      "d.time_zone",
      "d.country_code",
      "d.slot_minutes",
      "d.horizon_days",
      "st.id as service_type_id",
      "st.code",
      "st.name as service_type_name",
      "st.duration_minutes",
      "st.bay_type_id",
      "st.skill_id",
    ])
    .where("d.id", "=", dealershipId)
    .where("st.id", "=", serviceTypeId)
    .executeTakeFirst();
  if (row === undefined) return null;
  return {
    dealership: {
      id: row.dealership_id,
      dealerGroupId: row.dealer_group_id,
      name: row.dealership_name,
      timeZone: row.time_zone,
      countryCode: row.country_code,
      slotMinutes: row.slot_minutes,
      horizonDays: row.horizon_days,
    },
    serviceType: {
      id: row.service_type_id,
      code: row.code,
      name: row.service_type_name,
      durationMinutes: row.duration_minutes,
      bayTypeId: row.bay_type_id,
      skillId: row.skill_id,
    },
  };
}

async function openingHours(
  db: Kysely<Database>,
  dealershipId: string,
  date: Temporal.PlainDate,
): Promise<OpeningHours | null> {
  const row = await db
    .selectFrom("opening_hours")
    .select(["opens", "closes"])
    .where("dealership_id", "=", dealershipId)
    .where("iso_weekday", "=", date.dayOfWeek)
    .executeTakeFirst();
  if (row === undefined) return null;
  return { opens: Temporal.PlainTime.from(row.opens), closes: Temporal.PlainTime.from(row.closes) };
}

async function capableBays(
  db: Kysely<Database>,
  dealershipId: string,
  bayTypeId: string,
): Promise<DayResources["bays"]> {
  return db
    .selectFrom("bay")
    .select(["id", "name"])
    .where("dealership_id", "=", dealershipId)
    .where("bay_type_id", "=", bayTypeId)
    .where("active", "=", true)
    .orderBy("name")
    .orderBy("id")
    .execute();
}

async function qualifiedTechnicians(
  db: Kysely<Database>,
  dealershipId: string,
  skillId: string,
  date: Temporal.PlainDate,
): Promise<DayResources["technicians"]> {
  const onDate = date.toString();
  const rows = await db
    .selectFrom("technician as t")
    .innerJoin("technician_shift as s", "s.technician_id", "t.id")
    .select(["t.id", "t.display_name", "s.starts", "s.ends"])
    .where("t.dealership_id", "=", dealershipId)
    .where("t.active", "=", true)
    .where("s.iso_weekday", "=", date.dayOfWeek)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("qualification as q")
          .select("q.technician_id")
          .whereRef("q.technician_id", "=", "t.id")
          .where("q.skill_id", "=", skillId)
          .where("q.valid_from", "<=", onDate)
          .where((inner) =>
            inner.or([inner("q.valid_to", "is", null), inner("q.valid_to", ">=", onDate)]),
          ),
      ),
    )
    .orderBy("t.display_name")
    .orderBy("t.id")
    .execute();
  return rows.map((row) => ({
    id: row.id,
    displayName: row.display_name,
    shift: { starts: Temporal.PlainTime.from(row.starts), ends: Temporal.PlainTime.from(row.ends) },
  }));
}

async function liveAppointments(db: Kysely<Database>, day: DayBounds) {
  return db
    .selectFrom("appointment")
    .select(["bay_id", "technician_id", "starts_at", "ends_at"])
    .where("dealership_id", "=", day.dealershipId)
    .where("status", "in", LIVE_STATUSES)
    .where("starts_at", "<", day.dayEnd)
    .where("ends_at", ">", day.dayStart)
    .where(
      sql<boolean>`starts_at > ${day.dayStart}::timestamptz - make_interval(mins => (select max(duration_minutes) from service_type))`,
    )
    .execute();
}

async function blockedTime(db: Kysely<Database>, day: DayBounds) {
  return db
    .selectFrom("blocked_time")
    .select(["kind", "bay_id", "technician_id", "starts_at", "ends_at"])
    .where("dealership_id", "=", day.dealershipId)
    .where("starts_at", "<", day.dayEnd)
    .where("ends_at", ">", day.dayStart)
    .execute();
}

function countLoad(
  appointments: Array<{ bay_id: string; technician_id: string }>,
): Map<string, number> {
  const load = new Map<string, number>();
  for (const appointment of appointments) {
    for (const id of [appointment.bay_id, appointment.technician_id]) {
      load.set(id, (load.get(id) ?? 0) + 1);
    }
  }
  return load;
}

async function dayResources(
  db: Kysely<Database>,
  offered: { dealership: DayDealership; serviceType: DayServiceType },
  date: Temporal.PlainDate,
  renewLimit: RenewLimit | undefined,
): Promise<DayResources> {
  const { dealership, serviceType } = offered;
  const day: DayBounds = {
    dealershipId: dealership.id,
    dayStart: date.toZonedDateTime(dealership.timeZone).toInstant().toString(),
    dayEnd: date.add({ days: 1 }).toZonedDateTime(dealership.timeZone).toInstant().toString(),
  };
  await renewLimit?.();
  const bays = await capableBays(db, dealership.id, serviceType.bayTypeId);
  await renewLimit?.();
  const technicians = await qualifiedTechnicians(db, dealership.id, serviceType.skillId, date);
  await renewLimit?.();
  const appointments = await liveAppointments(db, day);
  await renewLimit?.();
  const blocked = await blockedTime(db, day);
  const busy: DayResources["busy"] = appointments.flatMap((a) => {
    const span = { from: parseDbInstant(a.starts_at), to: parseDbInstant(a.ends_at) };
    return [
      { kind: "bay" as const, id: a.bay_id, ...span },
      { kind: "technician" as const, id: a.technician_id, ...span },
    ];
  });
  const closures: DayResources["closures"] = [];
  for (const b of blocked) {
    const span = { from: parseDbInstant(b.starts_at), to: parseDbInstant(b.ends_at) };
    if (b.kind === "closure") closures.push(span);
    if (b.bay_id !== null) busy.push({ kind: "bay", id: b.bay_id, ...span });
    if (b.technician_id !== null) busy.push({ kind: "technician", id: b.technician_id, ...span });
  }
  return { bays, technicians, busy, closures, load: countLoad(appointments) };
}

export async function liveBookingsOfVehicle(
  db: Kysely<Database>,
  vehicleId: string,
  from: Temporal.Instant,
  until: Temporal.Instant | null,
): Promise<Interval[]> {
  let query = db
    .selectFrom("appointment")
    .select(["starts_at", "ends_at"])
    .where("vehicle_id", "=", vehicleId)
    .where("status", "in", LIVE_STATUSES)
    .where("ends_at", ">", from.toString());
  if (until !== null) query = query.where("starts_at", "<", until.toString());
  const rows = await query.execute();
  return rows.map((row) => ({
    from: parseDbInstant(row.starts_at),
    to: parseDbInstant(row.ends_at),
  }));
}

export async function loadDayResources(
  db: Kysely<Database>,
  args: { dealershipId: string; serviceTypeId: string; date: Temporal.PlainDate },
  renewLimit?: RenewLimit,
): Promise<DayContext | null> {
  const offered = await findOffered(db, args.dealershipId, args.serviceTypeId);
  if (offered === null) return null;
  await renewLimit?.();
  const hours = await openingHours(db, args.dealershipId, args.date);
  const res = await dayResources(db, offered, args.date, renewLimit);
  return { ...offered, hours, res };
}
