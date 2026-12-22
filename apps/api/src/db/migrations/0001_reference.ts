import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table dealer_group (
      id uuid primary key default gen_random_uuid(),
      name text not null,
      retention_days int not null default 2555,
      region text not null
    )
  `.execute(db);

  await sql`
    create table dealership (
      id uuid primary key default gen_random_uuid(),
      dealer_group_id uuid not null references dealer_group (id),
      name text not null,
      time_zone text not null,
      country_code char(2) not null,
      slot_minutes int not null default 15 check (slot_minutes > 0),
      horizon_days int not null default 60 check (horizon_days > 0),
      unique (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create table opening_hours (
      dealership_id uuid not null references dealership (id),
      iso_weekday int not null check (iso_weekday between 1 and 7),
      opens time not null,
      closes time not null,
      check (closes > opens),
      primary key (dealership_id, iso_weekday)
    )
  `.execute(db);

  await sql`
    create table bay_type (
      id uuid primary key default gen_random_uuid(),
      code text not null unique,
      name text not null
    )
  `.execute(db);

  await sql`
    create table skill (
      id uuid primary key default gen_random_uuid(),
      code text not null unique,
      name text not null
    )
  `.execute(db);

  await sql`
    create table bay (
      id uuid primary key default gen_random_uuid(),
      dealership_id uuid not null references dealership (id),
      bay_type_id uuid not null references bay_type (id),
      name text not null,
      active boolean not null default true,
      unique (dealership_id, id)
    )
  `.execute(db);

  await sql`
    create table technician (
      id uuid primary key default gen_random_uuid(),
      dealership_id uuid not null references dealership (id),
      display_name text not null,
      active boolean not null default true,
      unique (dealership_id, id)
    )
  `.execute(db);

  await sql`
    create table qualification (
      technician_id uuid not null references technician (id),
      skill_id uuid not null references skill (id),
      valid_from date not null,
      valid_to date null,
      check (valid_to is null or valid_to >= valid_from),
      primary key (technician_id, skill_id, valid_from)
    )
  `.execute(db);

  await sql`
    create table technician_shift (
      technician_id uuid not null references technician (id),
      iso_weekday int not null check (iso_weekday between 1 and 7),
      starts time not null,
      ends time not null,
      check (ends > starts),
      primary key (technician_id, iso_weekday)
    )
  `.execute(db);

  await sql`
    create table blocked_time (
      id uuid primary key default gen_random_uuid(),
      dealership_id uuid not null references dealership (id),
      kind text not null check (kind in ('technician_absence', 'bay_outage', 'closure')),
      technician_id uuid null,
      bay_id uuid null,
      starts_at timestamptz not null,
      ends_at timestamptz not null,
      check (ends_at > starts_at),
      check (
        (kind = 'technician_absence' and technician_id is not null and bay_id is null)
        or (kind = 'bay_outage' and bay_id is not null and technician_id is null)
        or (kind = 'closure' and technician_id is null and bay_id is null)
      ),
      foreign key (dealership_id, technician_id) references technician (dealership_id, id),
      foreign key (dealership_id, bay_id) references bay (dealership_id, id)
    )
  `.execute(db);

  await sql`
    create table service_type (
      id uuid primary key default gen_random_uuid(),
      code text not null unique,
      name text not null,
      duration_minutes int not null check (duration_minutes > 0),
      bay_type_id uuid not null references bay_type (id),
      skill_id uuid not null references skill (id)
    )
  `.execute(db);

  await sql`
    create table dealership_service_type (
      dealership_id uuid not null references dealership (id),
      service_type_id uuid not null references service_type (id),
      primary key (dealership_id, service_type_id)
    )
  `.execute(db);

  await sql`
    create table staff_member (
      id uuid primary key default gen_random_uuid(),
      dealer_group_id uuid not null references dealer_group (id),
      display_name text not null,
      unique (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create table staff_dealership (
      dealer_group_id uuid not null,
      staff_id uuid not null,
      dealership_id uuid not null,
      primary key (staff_id, dealership_id),
      foreign key (dealer_group_id, staff_id) references staff_member (dealer_group_id, id),
      foreign key (dealer_group_id, dealership_id) references dealership (dealer_group_id, id)
    )
  `.execute(db);
}
