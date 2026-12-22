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
import { surviveLostConnections } from "./pool.js";

const migrationFolder = path.join(import.meta.dirname, "migrations");
const migrationTables = [DEFAULT_MIGRATION_TABLE, DEFAULT_MIGRATION_LOCK_TABLE];
const appendOnlyTables = ["audit_entry"];

type Write = "insert" | "update" | "delete" | "truncate";

async function rolesGrantedOn(db: Kysely<unknown>, tables: string[]): Promise<string[]> {
  const { rows } = await sql<{ role: string }>`
    select distinct pg_get_userbyid(acl.grantee) as role
    from pg_class c
    cross join lateral (
      select grantee from aclexplode(c.relacl)
      union all
      select on_column.grantee
      from pg_attribute a
      cross join lateral aclexplode(a.attacl) as on_column
      where a.attrelid = c.oid
    ) as acl
    where c.oid = any(${tables}::text[]::regclass[])
      and acl.grantee not in (0, c.relowner)
  `.execute(db);
  return rows.map(({ role }) => role);
}

async function withdrawWrites(
  db: Kysely<unknown>,
  tables: string[],
  writes: Write[],
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`select from ${sql.table(DEFAULT_MIGRATION_LOCK_TABLE)} for update`.execute(trx);
    const roles = await rolesGrantedOn(trx, tables);
    await sql`
      revoke ${sql.join(writes.map((write) => sql.raw(write)))}
      on table ${sql.join(tables.map((table) => sql.table(table)))}
      from ${sql.join([sql`public`, ...roles.map((role) => sql.id(role))])}
      cascade
    `.execute(trx);
  });
}

export async function migrateToLatest(url: string): Promise<void> {
  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: surviveLostConnections(new pg.Pool({ connectionString: url })),
    }),
  });
  try {
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider({ fs, path, migrationFolder }),
    });
    const { error } = await migrator.migrateToLatest();
    if (error !== undefined) throw new Error("Migration failed", { cause: error });
    await withdrawWrites(db, appendOnlyTables, ["update", "delete", "truncate"]);
    await withdrawWrites(db, migrationTables, ["insert", "update", "delete", "truncate"]);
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
