import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table idempotency_key (
      caller_id uuid not null,
      key text not null,
      request_hash text not null,
      response_status int not null,
      response_body jsonb not null,
      created_at timestamptz not null default now(),
      primary key (caller_id, key)
    )
  `.execute(db);

  await sql`
    create table audit_entry (
      id bigint generated always as identity primary key,
      at timestamptz not null default now(),
      dealer_group_id uuid not null references dealer_group (id),
      actor_staff_id uuid not null,
      channel text not null,
      request_id text not null,
      entity_type text not null,
      entity_id uuid not null,
      action text not null,
      changes jsonb not null,
      customer_ids uuid[] not null default '{}',
      foreign key (dealer_group_id, actor_staff_id) references staff_member (dealer_group_id, id)
    )
  `.execute(db);

  await sql`
    create index on audit_entry using gin (customer_ids)
  `.execute(db);
}
