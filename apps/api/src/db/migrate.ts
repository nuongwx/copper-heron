import { promises as fs } from "node:fs";
import path from "node:path";
import { Kysely, PostgresDialect, sql } from "kysely";
import {
  DEFAULT_MIGRATION_LOCK_TABLE,
  DEFAULT_MIGRATION_TABLE,
  FileMigrationProvider,
  Migrator,
} from "kysely/migration";
import pg from "pg";
import { runCommandLine } from "../command-line.js";

const migrationFolder = path.join(import.meta.dirname, "migrations");
const migrationTables = [DEFAULT_MIGRATION_TABLE, DEFAULT_MIGRATION_LOCK_TABLE];

async function withdrawMigrationTableWrites(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ grantee: string }>`
    select distinct grantee from information_schema.role_table_grants
    where table_schema = current_schema()
      and table_name in (${sql.join(migrationTables)})
      and privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
      and grantor = current_user
      and grantee not in (current_user, 'PUBLIC')
  `.execute(db);
  const grantees = [sql`public`, ...rows.map(({ grantee }) => sql.id(grantee))];
  await sql`
    revoke insert, update, delete, truncate
    on table ${sql.join(migrationTables.map((table) => sql.table(table)))}
    from ${sql.join(grantees)}
  `.execute(db);
}

export async function migrateToLatest(url: string): Promise<void> {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url }) }),
  });
  try {
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider({ fs, path, migrationFolder }),
    });
    const { error } = await migrator.migrateToLatest();
    if (error !== undefined) throw new Error("Migration failed", { cause: error });
    await withdrawMigrationTableWrites(db);
  } finally {
    await db.destroy();
  }
}

async function runFromCommandLine(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    process.stderr.write("MIGRATION_DATABASE_URL is required\n");
    process.exitCode = 1;
    return;
  }
  await migrateToLatest(url);
}

if (import.meta.main) runCommandLine(runFromCommandLine);
