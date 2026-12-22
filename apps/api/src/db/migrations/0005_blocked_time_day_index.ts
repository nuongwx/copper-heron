import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index on blocked_time (dealership_id, ends_at, starts_at)
  `.execute(db);
}
