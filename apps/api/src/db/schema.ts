import type { Generated, GeneratedAlways, JSONColumnType } from "kysely";

type Json = JSONColumnType<Record<string, unknown>>;

export interface DealerGroupTable {
  id: Generated<string>;
  name: string;
  retention_days: Generated<number>;
  region: string;
}

export interface DealershipTable {
  id: Generated<string>;
  dealer_group_id: string;
  name: string;
  time_zone: string;
  country_code: string;
  slot_minutes: Generated<number>;
  horizon_days: Generated<number>;
}

export interface OpeningHoursTable {
  dealership_id: string;
  iso_weekday: number;
  opens: string;
  closes: string;
}

export interface BayTypeTable {
  id: Generated<string>;
  code: string;
  name: string;
}

export interface SkillTable {
  id: Generated<string>;
  code: string;
  name: string;
}

export interface BayTable {
  id: Generated<string>;
  dealership_id: string;
  bay_type_id: string;
  name: string;
  active: Generated<boolean>;
}

export interface TechnicianTable {
  id: Generated<string>;
  dealership_id: string;
  display_name: string;
  active: Generated<boolean>;
}

export interface QualificationTable {
  technician_id: string;
  skill_id: string;
  valid_from: string;
  valid_to: string | null;
}

export interface TechnicianShiftTable {
  technician_id: string;
  iso_weekday: number;
  starts: string;
  ends: string;
}

export type BlockedTimeKind = "technician_absence" | "bay_outage" | "closure";

export interface BlockedTimeTable {
  id: Generated<string>;
  dealership_id: string;
  kind: BlockedTimeKind;
  technician_id: string | null;
  bay_id: string | null;
  starts_at: string;
  ends_at: string;
}

export interface ServiceTypeTable {
  id: Generated<string>;
  code: string;
  name: string;
  duration_minutes: number;
  bay_type_id: string;
  skill_id: string;
}

export interface DealershipServiceTypeTable {
  dealership_id: string;
  service_type_id: string;
}

export interface StaffMemberTable {
  id: Generated<string>;
  dealer_group_id: string;
  display_name: string;
}

export interface StaffDealershipTable {
  dealer_group_id: string;
  staff_id: string;
  dealership_id: string;
}

export interface CustomerTable {
  id: Generated<string>;
  dealer_group_id: string;
  created_at: Generated<string>;
}

export interface CustomerContactTable {
  customer_id: string;
  dealer_group_id: string;
  name: string;
  email: string | null;
  email_normalised: string | null;
  phone: string | null;
  phone_normalised: string | null;
}

export interface VehicleTable {
  id: Generated<string>;
  dealer_group_id: string;
  created_at: Generated<string>;
}

export type VehicleIdentifierType = "vin" | "chassis" | "plate" | "authority_issued" | "other";

export interface VehicleIdentifierTable {
  id: Generated<string>;
  vehicle_id: string;
  dealer_group_id: string;
  type: VehicleIdentifierType;
  country: string | null;
  raw_value: string;
  normalised_value: string;
  created_at: Generated<string>;
}

export type AppointmentStatus = "confirmed" | "arrived" | "completed" | "cancelled";

export const LIVE_STATUSES = [
  "confirmed",
  "arrived",
  "completed",
] as const satisfies readonly AppointmentStatus[];

export interface AppointmentTable {
  id: Generated<string>;
  dealer_group_id: string;
  dealership_id: string;
  service_type_id: string;
  vehicle_id: string;
  bay_id: string;
  technician_id: string;
  local_start: string;
  time_zone: string;
  starts_at: string;
  ends_at: string;
  status: AppointmentStatus;
  channel: string;
  created_by_staff_id: string;
  created_at: Generated<string>;
}

export interface AppointmentCancellationTable {
  appointment_id: string;
  dealer_group_id: string;
  reason: string;
  cancelled_by_staff_id: string;
  cancelled_at: string;
}

export interface AppointmentPartyTable {
  appointment_id: string;
  dealer_group_id: string;
  role: "contact";
  customer_id: string;
}

export interface AppointmentDetailsCopyTable {
  appointment_id: string;
  contact_name: string;
  contact_email: string | null;
  contact_phone: string | null;
}

export interface AppointmentVehicleCopyTable {
  appointment_id: string;
  position: number;
  type: VehicleIdentifierType;
  country: string | null;
  raw_value: string;
}

export interface IdempotencyKeyTable {
  caller_id: string;
  key: string;
  request_hash: string;
  response_status: number;
  response_body: Json;
  created_at: Generated<string>;
}

export interface AuditEntryTable {
  id: GeneratedAlways<string>;
  at: Generated<string>;
  dealer_group_id: string;
  actor_staff_id: string;
  channel: string;
  request_id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  changes: Json;
  customer_ids: Generated<string[]>;
}

export interface Database {
  dealer_group: DealerGroupTable;
  dealership: DealershipTable;
  opening_hours: OpeningHoursTable;
  bay_type: BayTypeTable;
  skill: SkillTable;
  bay: BayTable;
  technician: TechnicianTable;
  qualification: QualificationTable;
  technician_shift: TechnicianShiftTable;
  blocked_time: BlockedTimeTable;
  service_type: ServiceTypeTable;
  dealership_service_type: DealershipServiceTypeTable;
  staff_member: StaffMemberTable;
  staff_dealership: StaffDealershipTable;
  customer: CustomerTable;
  customer_contact: CustomerContactTable;
  vehicle: VehicleTable;
  vehicle_identifier: VehicleIdentifierTable;
  appointment: AppointmentTable;
  appointment_cancellation: AppointmentCancellationTable;
  appointment_party: AppointmentPartyTable;
  appointment_details_copy: AppointmentDetailsCopyTable;
  appointment_vehicle_copy: AppointmentVehicleCopyTable;
  idempotency_key: IdempotencyKeyTable;
  audit_entry: AuditEntryTable;
}
