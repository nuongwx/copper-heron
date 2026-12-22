import type { DayBoard } from "@app/contract";
import type { Kysely } from "kysely";
import type { RenewLimit } from "../db/read-within.js";
import type { Database } from "../db/schema.js";
import { selectAppointmentRows, toAppointment } from "./appointment-view.js";

export async function loadDayBoard(
  db: Kysely<Database>,
  args: { dealershipId: string; date: Temporal.PlainDate },
  renewLimit: RenewLimit,
): Promise<DayBoard | null> {
  const dealership = await db
    .selectFrom("dealership")
    .select(["id", "time_zone"])
    .where("id", "=", args.dealershipId)
    .executeTakeFirst();
  if (dealership === undefined) return null;
  const timeZone = dealership.time_zone;
  const dayStart = args.date.toZonedDateTime({ timeZone }).toInstant().toString();
  const dayEnd = args.date.add({ days: 1 }).toZonedDateTime({ timeZone }).toInstant().toString();

  await renewLimit();
  const rows = await selectAppointmentRows(db)
    .where("a.dealership_id", "=", dealership.id)
    .where("a.starts_at", ">=", dayStart)
    .where("a.starts_at", "<", dayEnd)
    .orderBy("a.starts_at")
    .orderBy("b.name")
    .orderBy("a.id")
    .execute();
  const bookedBays = [...new Set(rows.map((row) => row.bay_id))];
  const bookedTechnicians = [...new Set(rows.map((row) => row.technician_id))];

  await renewLimit();
  const bays = await db
    .selectFrom("bay")
    .select(["id", "name"])
    .where("dealership_id", "=", dealership.id)
    .where((eb) =>
      bookedBays.length === 0
        ? eb("active", "=", true)
        : eb.or([eb("active", "=", true), eb("id", "in", bookedBays)]),
    )
    .orderBy("name")
    .orderBy("id")
    .execute();
  await renewLimit();
  const technicians = await db
    .selectFrom("technician")
    .select(["id", "display_name"])
    .where("dealership_id", "=", dealership.id)
    .where((eb) =>
      bookedTechnicians.length === 0
        ? eb("active", "=", true)
        : eb.or([eb("active", "=", true), eb("id", "in", bookedTechnicians)]),
    )
    .orderBy("display_name")
    .orderBy("id")
    .execute();

  return {
    dealershipId: dealership.id,
    date: args.date.toString(),
    timeZone,
    bays,
    technicians: technicians.map((row) => ({ id: row.id, displayName: row.display_name })),
    appointments: rows.map(toAppointment),
  };
}
