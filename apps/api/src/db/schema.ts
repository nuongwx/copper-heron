import type { Selectable } from "kysely";
import type { Appointment, BlockedTime, VehicleIdentifier } from "./generated.js";

export type {
  Appointment as AppointmentTable,
  AppointmentCancellation as AppointmentCancellationTable,
  AppointmentDetailsCopy as AppointmentDetailsCopyTable,
  AppointmentParty as AppointmentPartyTable,
  AppointmentVehicleCopy as AppointmentVehicleCopyTable,
  AuditEntry as AuditEntryTable,
  Bay as BayTable,
  BayType as BayTypeTable,
  BlockedTime as BlockedTimeTable,
  Customer as CustomerTable,
  CustomerContact as CustomerContactTable,
  DB as Database,
  DealerGroup as DealerGroupTable,
  Dealership as DealershipTable,
  DealershipServiceType as DealershipServiceTypeTable,
  IdempotencyKey as IdempotencyKeyTable,
  OpeningHours as OpeningHoursTable,
  Qualification as QualificationTable,
  ServiceType as ServiceTypeTable,
  Skill as SkillTable,
  StaffDealership as StaffDealershipTable,
  StaffMember as StaffMemberTable,
  Technician as TechnicianTable,
  TechnicianShift as TechnicianShiftTable,
  Vehicle as VehicleTable,
  VehicleIdentifier as VehicleIdentifierTable,
} from "./generated.js";

export type AppointmentStatus = Selectable<Appointment>["status"];

export type BlockedTimeKind = Selectable<BlockedTime>["kind"];

export type VehicleIdentifierType = Selectable<VehicleIdentifier>["type"];

export const LIVE_STATUSES = [
  "confirmed",
  "arrived",
  "completed",
] as const satisfies readonly AppointmentStatus[];
