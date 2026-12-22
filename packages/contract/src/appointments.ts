import { z } from "zod";
import { Problem } from "./errors.js";
import { IdInput, Instant, LocalDate, LocalDateTime } from "./reference.js";
import { isValidVin } from "./vin.js";

function hasNoControlCharacters(value: string): boolean {
  for (const character of value) {
    if (character.charCodeAt(0) <= 0x1f) return false;
  }
  return true;
}

const asciiLetterOrDigit = /[A-Za-z0-9]/;

function text() {
  return z.string().refine(hasNoControlCharacters, "Control characters are not allowed");
}

export const VehicleIdentifierType = z.enum([
  "vin",
  "chassis",
  "plate",
  "authority_issued",
  "other",
]);

export const VehicleIdentifierInput = z
  .strictObject({
    type: VehicleIdentifierType,
    value: text()
      .trim()
      .min(1)
      .max(32)
      .regex(asciiLetterOrDigit, "Must contain at least one letter or digit"),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
  })
  .refine(
    (identifier) => identifier.type !== "vin" || isValidVin(identifier.value, identifier.country),
    { path: ["value"], error: "Not a valid vehicle identification number" },
  );

export const ContactInput = z
  .strictObject({
    name: text().trim().min(1).max(120),
    email: text().trim().max(254).pipe(z.email()).optional(),
    phone: text().trim().min(1).max(32).optional(),
  })
  .refine((contact) => contact.email !== undefined || contact.phone !== undefined, {
    error: "An email or a phone number is required",
  });

export const CreateAppointmentRequest = z.strictObject({
  dealershipId: IdInput,
  serviceTypeId: IdInput,
  localStart: LocalDateTime,
  vehicle: z.strictObject({
    identifiers: z.array(VehicleIdentifierInput).min(1).max(5),
  }),
  contact: ContactInput,
  alternatives: z
    .strictObject({
      count: z.number().int().min(1).max(10),
      withinDays: z.number().int().min(0).max(14),
    })
    .optional(),
});

export const IdempotencyKeyHeader = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const AppointmentStatus = z.enum(["confirmed", "arrived", "completed", "cancelled"]);

export const Appointment = z.object({
  id: z.uuid(),
  dealershipId: z.uuid(),
  serviceTypeId: z.uuid(),
  vehicleId: z.uuid(),
  bay: z.object({ id: z.uuid(), name: z.string() }),
  technician: z.object({ id: z.uuid(), displayName: z.string() }),
  localStart: LocalDateTime,
  localEnd: LocalDateTime,
  timeZone: z.string(),
  startsAt: Instant,
  endsAt: Instant,
  status: AppointmentStatus,
  contact: z.object({
    name: z.string(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
  }),
  createdAt: Instant,
});

export const RefusalReason = z.enum(["no_bay", "no_technician", "vehicle_busy", "taken"]);

export const SlotUnavailableProblem = Problem.extend({
  reason: RefusalReason,
  alternatives: z
    .array(z.object({ localStart: LocalDateTime, capacity: z.number().int() }))
    .optional(),
});

export const CancelRequest = z.strictObject({
  reason: text().trim().min(1).max(500),
});

export const DayBoardQuery = z.object({
  dealershipId: IdInput,
  date: LocalDate,
});

export const DayBoard = z.object({
  dealershipId: z.uuid(),
  date: LocalDate,
  timeZone: z.string(),
  bays: z.array(z.object({ id: z.uuid(), name: z.string() })),
  technicians: z.array(z.object({ id: z.uuid(), displayName: z.string() })),
  appointments: z.array(Appointment),
});

export type VehicleIdentifierType = z.infer<typeof VehicleIdentifierType>;
export type VehicleIdentifierInput = z.infer<typeof VehicleIdentifierInput>;
export type ContactInput = z.infer<typeof ContactInput>;
export type CreateAppointmentRequest = z.infer<typeof CreateAppointmentRequest>;
export type IdempotencyKeyHeader = z.infer<typeof IdempotencyKeyHeader>;
export type AppointmentStatus = z.infer<typeof AppointmentStatus>;
export type Appointment = z.infer<typeof Appointment>;
export type RefusalReason = z.infer<typeof RefusalReason>;
export type SlotUnavailableProblem = z.infer<typeof SlotUnavailableProblem>;
export type CancelRequest = z.infer<typeof CancelRequest>;
export type DayBoardQuery = z.infer<typeof DayBoardQuery>;
export type DayBoard = z.infer<typeof DayBoard>;
