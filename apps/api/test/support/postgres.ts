import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { sql, type Kysely } from "kysely";
import { FileMigrationProvider, Migrator } from "kysely/migration";
import type pg from "pg";
import { createDb } from "../../src/db/kysely.js";
import { migrateToLatest } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { Database } from "../../src/db/schema.js";
import { migrationsDirectory } from "../../src/routes/health.js";

export interface TestConnection {
  url: string;
  pool: pg.Pool;
  db: Kysely<Database>;
}

export interface TestDatabase {
  owner: TestConnection;
  app: TestConnection;
  stop(): Promise<void>;
}

const appRoleScript = new URL("../../../../ops/postgres/app-role.sql", import.meta.url);

function connect(url: string): TestConnection {
  const pool = createPool(url, { max: 10, connectionTimeoutMillis: 5000 });
  return { url, pool, db: createDb(pool) };
}

function asUser(url: string, user: string, password: string): string {
  const signedIn = new URL(url);
  signedIn.username = user;
  signedIn.password = password;
  return signedIn.toString();
}

export async function migrateThrough(db: Kysely<Database>, newest: string): Promise<void> {
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({
      fs,
      path,
      migrationFolder: fileURLToPath(migrationsDirectory),
    }),
  });
  const { error } = await migrator.migrateTo(newest);
  if (error !== undefined) throw new Error("Migration failed", { cause: error });
}

export async function startTestDatabase(
  options: { migrated: boolean } = { migrated: true },
): Promise<TestDatabase> {
  const container = await new PostgreSqlContainer("postgres:18-alpine")
    .withUsername("owner")
    .withPassword("owner")
    .withDatabase("app")
    .start();
  const ownerUrl = container.getConnectionUri();
  const owner = connect(ownerUrl);
  await sql.raw(await fs.readFile(appRoleScript, "utf8")).execute(owner.db);
  if (options.migrated) await migrateToLatest(ownerUrl);
  const app = connect(asUser(ownerUrl, "app", "app"));
  return {
    owner,
    app,
    async stop() {
      await app.pool.end();
      await owner.pool.end();
      await container.stop();
    },
  };
}

export async function stopTestDatabase(started: TestDatabase | undefined): Promise<void> {
  if (started === undefined) return;
  await started.stop();
}
