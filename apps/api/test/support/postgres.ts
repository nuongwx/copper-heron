import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { Kysely } from "kysely";
import type pg from "pg";
import { createDb } from "../../src/db/kysely.js";
import { migrateToLatest } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { Database } from "../../src/db/schema.js";

export interface TestDatabase {
  url: string;
  pool: pg.Pool;
  db: Kysely<Database>;
  stop(): Promise<void>;
}

export async function startTestDatabase(
  options: { migrated: boolean } = { migrated: true },
): Promise<TestDatabase> {
  const container = await new PostgreSqlContainer("postgres:18-alpine").start();
  const url = container.getConnectionUri();
  if (options.migrated) await migrateToLatest(url);
  const pool = createPool(url, { max: 10, connectionTimeoutMillis: 5000 });
  const db = createDb(pool);
  return {
    url,
    pool,
    db,
    async stop() {
      await db.destroy();
      await container.stop();
    },
  };
}

export async function stopTestDatabase(started: TestDatabase | undefined): Promise<void> {
  if (started === undefined) return;
  await started.stop();
}
