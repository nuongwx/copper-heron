import { sql, type Kysely } from "kysely";
import { createDb } from "../db/kysely.js";
import { createPool } from "../db/pool.js";
import type { Database } from "../db/schema.js";

export async function resetDatabase(db: Kysely<Database>): Promise<void> {
  const tables = await sql<{ tablename: string }>`
    select tablename from pg_tables
    where schemaname = current_schema()
      and tablename not in ('kysely_migration', 'kysely_migration_lock')
  `.execute(db);
  if (tables.rows.length === 0) return;
  const names = tables.rows.map((row) => sql.table(row.tablename));
  await sql`truncate table ${sql.join(names)} restart identity cascade`.execute(db);
}

async function runFromCommandLine(): Promise<void> {
  if (process.env.NODE_ENV === "production") {
    process.stderr.write("db:reset refuses to run when NODE_ENV=production\n");
    process.exitCode = 1;
    return;
  }
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    process.stderr.write("MIGRATION_DATABASE_URL is required\n");
    process.exitCode = 1;
    return;
  }
  const db = createDb(createPool(url, { max: 1, connectionTimeoutMillis: 5000 }));
  try {
    await resetDatabase(db);
  } finally {
    await db.destroy();
  }
}

if (import.meta.main) {
  runFromCommandLine().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
