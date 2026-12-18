import { promises as fs } from "node:fs";
import path from "node:path";
import { Kysely, PostgresDialect } from "kysely";
import { FileMigrationProvider, Migrator } from "kysely/migration";
import pg from "pg";

const migrationFolder = path.join(import.meta.dirname, "migrations");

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

if (import.meta.main) {
  runFromCommandLine().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
