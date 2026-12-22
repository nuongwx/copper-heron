import type { Insertable, Kysely, Transaction } from "kysely";
import type {
  BlockedTimeTable,
  Database,
  DealershipTable,
  TechnicianShiftTable,
} from "../db/schema.js";
import { SEED_IDS, type SeedIds } from "./fixtures.js";

const ids = SEED_IDS;
const QUALIFIED_SINCE = "2020-01-01";

type DailyHours = readonly [isoWeekday: number, from: string, to: string];

function mondayToFriday(from: string, to: string): DailyHours[] {
  return [1, 2, 3, 4, 5].map((day) => [day, from, to] as const);
}

const SATURDAY_MORNING: DailyHours = [6, "09:00", "13:00"];
const OPENING_HOURS: DailyHours[] = [...mondayToFriday("08:00", "18:00"), SATURDAY_MORNING];

const dealerGroups = [
  { id: ids.dealerGroups.northfield, name: "Northfield Motor Group", region: "uk" },
  { id: ids.dealerGroups.saigon, name: "Saigon Auto Care", region: "vn" },
];

const dealerships = [
  {
    id: ids.dealerships.riverside,
    dealer_group_id: ids.dealerGroups.northfield,
    name: "Northfield Riverside",
    time_zone: "Europe/London",
    country_code: "GB",
  },
  {
    id: ids.dealerships.hilltop,
    dealer_group_id: ids.dealerGroups.northfield,
    name: "Northfield Hilltop",
    time_zone: "Europe/London",
    country_code: "GB",
  },
  {
    id: ids.dealerships.district7,
    dealer_group_id: ids.dealerGroups.saigon,
    name: "District 7",
    time_zone: "Asia/Ho_Chi_Minh",
    country_code: "VN",
  },
] satisfies (Insertable<DealershipTable> & { id: string })[];

const bayTypes = [
  { id: ids.bayTypes.lift, code: "lift", name: "Lift" },
  { id: ids.bayTypes.alignment, code: "alignment", name: "Alignment" },
];

const skills = [
  { id: ids.skills.general, code: "general", name: "General" },
  { id: ids.skills.alignment, code: "alignment", name: "Alignment" },
];

const serviceTypes = [
  {
    id: ids.serviceTypes.oil,
    code: "oil",
    name: "Oil and filter",
    duration_minutes: 45,
    bay_type_id: ids.bayTypes.lift,
    skill_id: ids.skills.general,
  },
  {
    id: ids.serviceTypes.inspection,
    code: "inspection",
    name: "Annual inspection",
    duration_minutes: 60,
    bay_type_id: ids.bayTypes.lift,
    skill_id: ids.skills.general,
  },
  {
    id: ids.serviceTypes.alignment,
    code: "alignment",
    name: "Wheel alignment",
    duration_minutes: 60,
    bay_type_id: ids.bayTypes.alignment,
    skill_id: ids.skills.alignment,
  },
];

const offered = [
  [ids.dealerships.riverside, ids.serviceTypes.oil],
  [ids.dealerships.riverside, ids.serviceTypes.inspection],
  [ids.dealerships.riverside, ids.serviceTypes.alignment],
  [ids.dealerships.hilltop, ids.serviceTypes.oil],
  [ids.dealerships.hilltop, ids.serviceTypes.inspection],
  [ids.dealerships.district7, ids.serviceTypes.oil],
  [ids.dealerships.district7, ids.serviceTypes.inspection],
] as const;

const bays = [
  [ids.bays.riversideLift1, ids.dealerships.riverside, ids.bayTypes.lift, "Lift 1"],
  [ids.bays.riversideLift2, ids.dealerships.riverside, ids.bayTypes.lift, "Lift 2"],
  [ids.bays.riversideLift3, ids.dealerships.riverside, ids.bayTypes.lift, "Lift 3"],
  [ids.bays.riversideAlignment1, ids.dealerships.riverside, ids.bayTypes.alignment, "Alignment 1"],
  [ids.bays.hilltopLift1, ids.dealerships.hilltop, ids.bayTypes.lift, "Lift 1"],
  [ids.bays.hilltopLift2, ids.dealerships.hilltop, ids.bayTypes.lift, "Lift 2"],
  [ids.bays.district7Lift1, ids.dealerships.district7, ids.bayTypes.lift, "Lift 1"],
  [ids.bays.district7Lift2, ids.dealerships.district7, ids.bayTypes.lift, "Lift 2"],
] as const;

interface TechnicianSeed {
  id: string;
  dealershipId: string;
  name: string;
  skillIds: string[];
  shifts: DailyHours[];
}

const generalOnly = [ids.skills.general];

const technicians: TechnicianSeed[] = [
  {
    id: ids.technicians.ana,
    dealershipId: ids.dealerships.riverside,
    name: "Ana",
    skillIds: [ids.skills.general, ids.skills.alignment],
    shifts: mondayToFriday("08:00", "16:30"),
  },
  {
    id: ids.technicians.ben,
    dealershipId: ids.dealerships.riverside,
    name: "Ben",
    skillIds: generalOnly,
    shifts: [...mondayToFriday("09:00", "17:00").slice(1), SATURDAY_MORNING],
  },
  {
    id: ids.technicians.chi,
    dealershipId: ids.dealerships.riverside,
    name: "Chi",
    skillIds: generalOnly,
    shifts: mondayToFriday("10:00", "18:00"),
  },
  {
    id: ids.technicians.dev,
    dealershipId: ids.dealerships.riverside,
    name: "Dev",
    skillIds: generalOnly,
    shifts: mondayToFriday("08:00", "18:00"),
  },
  ...(
    [
      [ids.technicians.eve, ids.dealerships.hilltop, "Eve"],
      [ids.technicians.femi, ids.dealerships.hilltop, "Femi"],
      [ids.technicians.hoa, ids.dealerships.district7, "Hoa"],
      [ids.technicians.minh, ids.dealerships.district7, "Minh"],
    ] as const
  ).map(([id, dealershipId, name]) => ({
    id,
    dealershipId,
    name,
    skillIds: generalOnly,
    shifts: OPENING_HOURS,
  })),
];

export const seededStaff = [
  {
    id: ids.staff.riley,
    dealerGroupId: ids.dealerGroups.northfield,
    name: "Riley",
    dealershipIds: [ids.dealerships.riverside, ids.dealerships.hilltop],
  },
  {
    id: ids.staff.sam,
    dealerGroupId: ids.dealerGroups.northfield,
    name: "Sam",
    dealershipIds: [ids.dealerships.riverside],
  },
  {
    id: ids.staff.linh,
    dealerGroupId: ids.dealerGroups.saigon,
    name: "Linh",
    dealershipIds: [ids.dealerships.district7],
  },
];

const LAST_WEEKDAY = 5;
const DAYS_PER_WEEK = 7;
const everyWeekday: ReadonlySet<number> = new Set([1, 2, 3, 4, 5]);

function nextWeekday(
  date: Temporal.PlainDate,
  allowed: ReadonlySet<number> = everyWeekday,
): Temporal.PlainDate {
  for (let days = 1; days <= DAYS_PER_WEEK; days += 1) {
    const next = date.add({ days });
    if (next.dayOfWeek <= LAST_WEEKDAY && allowed.has(next.dayOfWeek)) return next;
  }
  throw new Error(`No weekday in ${[...allowed].join(", ")}`);
}

function shiftDaysOf(technicianId: string): ReadonlySet<number> {
  const technician = technicians.find((candidate) => candidate.id === technicianId);
  return new Set(technician?.shifts.map(([isoWeekday]) => isoWeekday));
}

function instantAt(date: Temporal.PlainDate, time: string, timeZone: string): string {
  return date
    .toZonedDateTime({ timeZone, plainTime: Temporal.PlainTime.from(time) })
    .toInstant()
    .toString();
}

function startOfDay(date: Temporal.PlainDate, timeZone: string): string {
  return date.toZonedDateTime({ timeZone }).toInstant().toString();
}

function blockedTimeFor(
  dealership: (typeof dealerships)[number],
  now: Temporal.Instant,
): Insertable<BlockedTimeTable>[] {
  const zone = dealership.time_zone;
  const today = now.toZonedDateTimeISO(zone).toPlainDate();
  const firstWeekday = nextWeekday(today);
  if (dealership.id === ids.dealerships.riverside) {
    const benAbsentOn = nextWeekday(today, shiftDaysOf(ids.technicians.ben));
    return [
      {
        id: ids.blockedTimes.benAbsence,
        dealership_id: dealership.id,
        kind: "technician_absence",
        technician_id: ids.technicians.ben,
        starts_at: instantAt(benAbsentOn, "13:00", zone),
        ends_at: instantAt(benAbsentOn, "17:00", zone),
      },
      {
        id: ids.blockedTimes.riversideLift3Outage,
        dealership_id: dealership.id,
        kind: "bay_outage",
        bay_id: ids.bays.riversideLift3,
        starts_at: instantAt(firstWeekday, "08:00", zone),
        ends_at: instantAt(firstWeekday, "12:00", zone),
      },
    ];
  }
  if (dealership.id === ids.dealerships.hilltop) {
    const closedDay = nextWeekday(firstWeekday);
    return [
      {
        id: ids.blockedTimes.hilltopClosure,
        dealership_id: dealership.id,
        kind: "closure",
        starts_at: startOfDay(closedDay, zone),
        ends_at: startOfDay(closedDay.add({ days: 1 }), zone),
      },
    ];
  }
  return [];
}

async function insertBlockedTime(trx: Transaction<Database>, now: Temporal.Instant): Promise<void> {
  const alreadyBlocked = new Set(
    (await trx.selectFrom("blocked_time").select("dealership_id").distinct().execute()).map(
      (row) => row.dealership_id,
    ),
  );
  const rows = dealerships
    .filter((dealership) => !alreadyBlocked.has(dealership.id))
    .flatMap((dealership) => blockedTimeFor(dealership, now));
  if (rows.length === 0) return;
  await trx
    .insertInto("blocked_time")
    .values(rows)
    .onConflict((oc) => oc.doNothing())
    .execute();
}

function shiftRows(): Insertable<TechnicianShiftTable>[] {
  return technicians.flatMap((technician) =>
    technician.shifts.map(([isoWeekday, starts, ends]) => ({
      technician_id: technician.id,
      iso_weekday: isoWeekday,
      starts,
      ends,
    })),
  );
}

async function insertReference(trx: Transaction<Database>): Promise<void> {
  await trx
    .insertInto("dealer_group")
    .values(dealerGroups)
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("dealership")
    .values(dealerships)
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("opening_hours")
    .values(
      dealerships.flatMap((dealership) =>
        OPENING_HOURS.map(([isoWeekday, opens, closes]) => ({
          dealership_id: dealership.id,
          iso_weekday: isoWeekday,
          opens,
          closes,
        })),
      ),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("bay_type")
    .values(bayTypes)
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("skill")
    .values(skills)
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("service_type")
    .values(serviceTypes)
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("dealership_service_type")
    .values(
      offered.map(([dealershipId, serviceTypeId]) => ({
        dealership_id: dealershipId,
        service_type_id: serviceTypeId,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
}

async function insertResources(trx: Transaction<Database>): Promise<void> {
  await trx
    .insertInto("bay")
    .values(
      bays.map(([id, dealershipId, bayTypeId, name]) => ({
        id,
        dealership_id: dealershipId,
        bay_type_id: bayTypeId,
        name,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("technician")
    .values(
      technicians.map((technician) => ({
        id: technician.id,
        dealership_id: technician.dealershipId,
        display_name: technician.name,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("qualification")
    .values(
      technicians.flatMap((technician) =>
        technician.skillIds.map((skillId) => ({
          technician_id: technician.id,
          skill_id: skillId,
          valid_from: QUALIFIED_SINCE,
        })),
      ),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("technician_shift")
    .values(shiftRows())
    .onConflict((oc) => oc.doNothing())
    .execute();
}

async function insertStaff(trx: Transaction<Database>): Promise<void> {
  await trx
    .insertInto("staff_member")
    .values(
      seededStaff.map((member) => ({
        id: member.id,
        dealer_group_id: member.dealerGroupId,
        display_name: member.name,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto("staff_dealership")
    .values(
      seededStaff.flatMap((member) =>
        member.dealershipIds.map((dealershipId) => ({
          dealer_group_id: member.dealerGroupId,
          staff_id: member.id,
          dealership_id: dealershipId,
        })),
      ),
    )
    .onConflict((oc) => oc.doNothing())
    .execute();
}

export async function seed(db: Kysely<Database>, now: Temporal.Instant): Promise<SeedIds> {
  await db.transaction().execute(async (trx) => {
    await insertReference(trx);
    await insertResources(trx);
    await insertStaff(trx);
    await insertBlockedTime(trx, now);
  });
  return SEED_IDS;
}
