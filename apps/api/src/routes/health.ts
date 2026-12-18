import { readdir } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";
import type { Database } from "../db/schema.js";

const migrationsDir = new URL("../../migrations/", import.meta.url);

async function newestMigrationFile(): Promise<string | null> {
  const files = (await readdir(migrationsDir)).filter((f) => /\.(ts|js)$/.test(f)).sort();
  const last = files.at(-1);
  return last ? last.replace(/\.(ts|js)$/, "") : null;
}

async function notReadyReason(db: Kysely<Database> | null): Promise<string | null> {
  if (!db) return "database not configured";
  try {
    const result = await sql<{ name: string }>`
      select name from kysely_migration order by name desc limit 1
    `.execute(db);
    const applied = result.rows[0]?.name ?? null;
    const expected = await newestMigrationFile();
    return applied === expected ? null : "migrations not up to date";
  } catch {
    return "database unavailable";
  }
}

export function registerHealthRoutes(app: FastifyInstance, db: Kysely<Database> | null): void {
  app.get("/health", () => ({ status: "ok" }));
  app.get("/ready", async (_request, reply) => {
    const reason = await notReadyReason(db);
    if (reason === null) return { status: "ready" };
    return reply.code(503).send({ status: "not_ready", reason });
  });
}
