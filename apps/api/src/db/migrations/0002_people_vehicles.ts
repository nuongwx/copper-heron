import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table customer (
      id uuid primary key default gen_random_uuid(),
      dealer_group_id uuid not null references dealer_group (id),
      created_at timestamptz not null default now(),
      unique (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create table customer_contact (
      customer_id uuid primary key,
      dealer_group_id uuid not null,
      name text not null,
      email text null,
      email_normalised text null,
      phone text null,
      phone_normalised text null,
      foreign key (dealer_group_id, customer_id) references customer (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create index on customer_contact (dealer_group_id, email_normalised)
  `.execute(db);

  await sql`
    create index on customer_contact (dealer_group_id, phone_normalised)
  `.execute(db);

  await sql`
    create table vehicle (
      id uuid primary key default gen_random_uuid(),
      dealer_group_id uuid not null references dealer_group (id),
      created_at timestamptz not null default now(),
      unique (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create table vehicle_identifier (
      id uuid primary key default gen_random_uuid(),
      vehicle_id uuid not null,
      dealer_group_id uuid not null,
      type text not null check (type in ('vin', 'chassis', 'plate', 'authority_issued', 'other')),
      country char(2) null,
      raw_value text not null,
      normalised_value text not null,
      created_at timestamptz not null default now(),
      foreign key (dealer_group_id, vehicle_id) references vehicle (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create index on vehicle_identifier (dealer_group_id, type, normalised_value)
  `.execute(db);
}
