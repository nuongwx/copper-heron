import type { Appointment } from "@app/contract";
import type { Kysely } from "kysely";
import { parseDbInstant } from "../db/pool.js";
import type { AppointmentStatus, Database } from "../db/schema.js";

export interface AppointmentRow {
  id: string;
  dealership_id: string;
  service_type_id: string;
  vehicle_id: string;
  bay_id: string;
  bay_name: string;
  technician_id: string;
  technician_name: string;
  local_start: string;
  time_zone: string;
  starts_at: string;
  ends_at: string;
  status: AppointmentStatus;
  created_at: string;
  contact_name: string;
  contact_email: string | null;
  contact_phone: string | null;
}

export function selectAppointmentRows(db: Kysely<Database>) {
  return db
    .selectFrom("appointment as a")
    .innerJoin("bay as b", "b.id", "a.bay_id")
    .innerJoin("technician as t", "t.id", "a.technician_id")
    .innerJoin("appointment_details_copy as c", "c.appointment_id", "a.id")
    .select([
      "a.id",
      "a.dealership_id",
      "a.service_type_id",
      "a.vehicle_id",
      "a.bay_id",
      "b.name as bay_name",
      "a.technician_id",
      "t.display_name as technician_name",
      "a.local_start",
      "a.time_zone",
      "a.starts_at",
      "a.ends_at",
      "a.status",
      "a.created_at",
      "c.contact_name",
      "c.contact_email",
      "c.contact_phone",
    ]);
}

export async function findAppointmentRow(
  db: Kysely<Database>,
  id: string,
): Promise<AppointmentRow | undefined> {
  return selectAppointmentRows(db).where("a.id", "=", id).executeTakeFirst();
}

function wireLocal(value: Temporal.PlainDateTime): string {
  return value.toString({ smallestUnit: "minute" });
}

export function toAppointment(row: AppointmentRow): Appointment {
  const startsAt = parseDbInstant(row.starts_at);
  const endsAt = parseDbInstant(row.ends_at);
  return {
    id: row.id,
    dealershipId: row.dealership_id,
    serviceTypeId: row.service_type_id,
    vehicleId: row.vehicle_id,
    bay: { id: row.bay_id, name: row.bay_name },
    technician: { id: row.technician_id, displayName: row.technician_name },
    localStart: wireLocal(Temporal.PlainDateTime.from(row.local_start)),
    localEnd: wireLocal(endsAt.toZonedDateTimeISO(row.time_zone).toPlainDateTime()),
    timeZone: row.time_zone,
    startsAt: startsAt.toString(),
    endsAt: endsAt.toString(),
    status: row.status,
    contact: { name: row.contact_name, email: row.contact_email, phone: row.contact_phone },
    createdAt: parseDbInstant(row.created_at).toString(),
  };
}
