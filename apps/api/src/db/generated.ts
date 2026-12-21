import type { ColumnType, GeneratedAlways, JSONColumnType } from "kysely";

export type Generated<T> =
  T extends ColumnType<infer S, infer I, infer U>
    ? ColumnType<S, I | undefined, U>
    : ColumnType<T, T | undefined, T>;

export interface Appointment {
  bay_id: string;
  channel: string;
  created_at: Generated<string>;
  created_by_staff_id: string;
  dealer_group_id: string;
  dealership_id: string;
  ends_at: string;
  id: Generated<string>;
  local_start: string;
  service_type_id: string;
  starts_at: string;
  status: "confirmed" | "arrived" | "completed" | "cancelled";
  technician_id: string;
  time_zone: string;
  vehicle_id: string;
}

export interface AppointmentCancellation {
  appointment_id: string;
  cancelled_at: string;
  cancelled_by_staff_id: string;
  dealer_group_id: string;
  reason: string;
}

export interface AppointmentDetailsCopy {
  appointment_id: string;
  contact_email: string | null;
  contact_name: string;
  contact_phone: string | null;
}

export interface AppointmentParty {
  appointment_id: string;
  customer_id: string;
  dealer_group_id: string;
  role: "contact";
}

export interface AppointmentVehicleCopy {
  appointment_id: string;
  country: string | null;
  position: number;
  raw_value: string;
  type: "vin" | "chassis" | "plate" | "authority_issued" | "other";
}

export interface AuditEntry {
  action: string;
  actor_staff_id: string;
  at: Generated<string>;
  changes: JSONColumnType<Record<string, unknown>>;
  channel: string;
  customer_ids: Generated<string[]>;
  dealer_group_id: string;
  entity_id: string;
  entity_type: string;
  id: GeneratedAlways<string>;
  request_id: string;
}

export interface Bay {
  active: Generated<boolean>;
  bay_type_id: string;
  dealership_id: string;
  id: Generated<string>;
  name: string;
}

export interface BayType {
  code: string;
  id: Generated<string>;
  name: string;
}

export interface BlockedTime {
  bay_id: string | null;
  dealership_id: string;
  ends_at: string;
  id: Generated<string>;
  kind: "technician_absence" | "bay_outage" | "closure";
  starts_at: string;
  technician_id: string | null;
}

export interface Customer {
  created_at: Generated<string>;
  dealer_group_id: string;
  id: Generated<string>;
}

export interface CustomerContact {
  customer_id: string;
  dealer_group_id: string;
  email: string | null;
  email_normalised: string | null;
  name: string;
  phone: string | null;
  phone_normalised: string | null;
}

export interface DealerGroup {
  id: Generated<string>;
  name: string;
  region: string;
  retention_days: Generated<number>;
}

export interface Dealership {
  country_code: string;
  dealer_group_id: string;
  horizon_days: Generated<number>;
  id: Generated<string>;
  name: string;
  slot_minutes: Generated<number>;
  time_zone: string;
}

export interface DealershipServiceType {
  dealership_id: string;
  service_type_id: string;
}

export interface IdempotencyKey {
  caller_id: string;
  created_at: Generated<string>;
  key: string;
  request_hash: string;
  response_body: JSONColumnType<Record<string, unknown>>;
  response_status: number;
}

export interface OpeningHours {
  closes: string;
  dealership_id: string;
  iso_weekday: number;
  opens: string;
}

export interface Qualification {
  skill_id: string;
  technician_id: string;
  valid_from: string;
  valid_to: string | null;
}

export interface ServiceType {
  bay_type_id: string;
  code: string;
  duration_minutes: number;
  id: Generated<string>;
  name: string;
  skill_id: string;
}

export interface Skill {
  code: string;
  id: Generated<string>;
  name: string;
}

export interface StaffDealership {
  dealer_group_id: string;
  dealership_id: string;
  staff_id: string;
}

export interface StaffMember {
  dealer_group_id: string;
  display_name: string;
  id: Generated<string>;
}

export interface Technician {
  active: Generated<boolean>;
  dealership_id: string;
  display_name: string;
  id: Generated<string>;
}

export interface TechnicianShift {
  ends: string;
  iso_weekday: number;
  starts: string;
  technician_id: string;
}

export interface Vehicle {
  created_at: Generated<string>;
  dealer_group_id: string;
  id: Generated<string>;
}

export interface VehicleIdentifier {
  country: string | null;
  created_at: Generated<string>;
  dealer_group_id: string;
  id: Generated<string>;
  normalised_value: string;
  raw_value: string;
  type: "vin" | "chassis" | "plate" | "authority_issued" | "other";
  vehicle_id: string;
}

export interface DB {
  appointment: Appointment;
  appointment_cancellation: AppointmentCancellation;
  appointment_details_copy: AppointmentDetailsCopy;
  appointment_party: AppointmentParty;
  appointment_vehicle_copy: AppointmentVehicleCopy;
  audit_entry: AuditEntry;
  bay: Bay;
  bay_type: BayType;
  blocked_time: BlockedTime;
  customer: Customer;
  customer_contact: CustomerContact;
  dealer_group: DealerGroup;
  dealership: Dealership;
  dealership_service_type: DealershipServiceType;
  idempotency_key: IdempotencyKey;
  opening_hours: OpeningHours;
  qualification: Qualification;
  service_type: ServiceType;
  skill: Skill;
  staff_dealership: StaffDealership;
  staff_member: StaffMember;
  technician: Technician;
  technician_shift: TechnicianShift;
  vehicle: Vehicle;
  vehicle_identifier: VehicleIdentifier;
}
