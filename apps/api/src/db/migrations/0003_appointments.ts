import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`create extension if not exists btree_gist`.execute(db);

  await sql`
    create table appointment (
      id uuid primary key default gen_random_uuid(),
      dealer_group_id uuid not null,
      dealership_id uuid not null,
      service_type_id uuid not null references service_type (id),
      vehicle_id uuid not null,
      bay_id uuid not null,
      technician_id uuid not null,
      local_start timestamp not null,
      time_zone text not null,
      starts_at timestamptz not null,
      ends_at timestamptz not null,
      status text not null check (status in ('confirmed', 'arrived', 'completed', 'cancelled')),
      channel text not null,
      created_by_staff_id uuid not null,
      created_at timestamptz not null default now(),
      unique (dealer_group_id, id),
      check (ends_at > starts_at),
      foreign key (dealership_id, bay_id) references bay (dealership_id, id),
      foreign key (dealership_id, technician_id) references technician (dealership_id, id),
      foreign key (dealer_group_id, dealership_id) references dealership (dealer_group_id, id),
      foreign key (dealer_group_id, vehicle_id) references vehicle (dealer_group_id, id),
      foreign key (dealer_group_id, created_by_staff_id) references staff_member (dealer_group_id, id),
      constraint appointment_bay_no_overlap exclude using gist (
        bay_id with =,
        tstzrange(starts_at, ends_at) with &&
      ) where (status in ('confirmed', 'arrived', 'completed')),
      constraint appointment_technician_no_overlap exclude using gist (
        technician_id with =,
        tstzrange(starts_at, ends_at) with &&
      ) where (status in ('confirmed', 'arrived', 'completed')),
      constraint appointment_vehicle_no_overlap exclude using gist (
        vehicle_id with =,
        tstzrange(starts_at, ends_at) with &&
      ) where (status in ('confirmed', 'arrived', 'completed'))
    )
  `.execute(db);

  await sql`
    create index on appointment (dealership_id, starts_at)
  `.execute(db);

  await sql`
    create table appointment_cancellation (
      appointment_id uuid primary key,
      dealer_group_id uuid not null,
      reason text not null,
      cancelled_by_staff_id uuid not null,
      cancelled_at timestamptz not null,
      foreign key (dealer_group_id, appointment_id) references appointment (dealer_group_id, id),
      foreign key (dealer_group_id, cancelled_by_staff_id)
        references staff_member (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create table appointment_party (
      appointment_id uuid not null,
      dealer_group_id uuid not null,
      role text not null check (role in ('contact')),
      customer_id uuid not null,
      primary key (appointment_id, role),
      foreign key (dealer_group_id, appointment_id) references appointment (dealer_group_id, id),
      foreign key (dealer_group_id, customer_id) references customer (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create table appointment_details_copy (
      appointment_id uuid primary key references appointment (id),
      contact_name text not null,
      contact_email text null,
      contact_phone text null
    )
  `.execute(db);

  await sql`
    create table appointment_vehicle_copy (
      appointment_id uuid not null references appointment (id),
      position int not null,
      type text not null check (type in ('vin', 'chassis', 'plate', 'authority_issued', 'other')),
      country char(2) null,
      raw_value text not null,
      primary key (appointment_id, position)
    )
  `.execute(db);
}
