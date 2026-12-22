import { sql, type Kysely } from "kysely";
import { runCommandLine } from "../command-line.js";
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

function refusalReason(env: NodeJS.ProcessEnv): string | null {
  if (env.NODE_ENV === "production") return "db:reset refuses to run when NODE_ENV=production";
  if (env.ALLOW_DB_RESET !== "true") {
    return "db:reset empties every table and runs only with ALLOW_DB_RESET=true";
  }
  return null;
}

async function runFromCommandLine(): Promise<void> {
  const refusal = refusalReason(process.env);
  if (refusal !== null) {
    process.stderr.write(`${refusal}\n`);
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

if (import.meta.main) runCommandLine(runFromCommandLine);
