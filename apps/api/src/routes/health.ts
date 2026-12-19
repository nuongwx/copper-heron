import { readdir } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql, type Kysely } from "kysely";
import type { Database } from "../db/schema.js";
import { fieldOf } from "../error-fields.js";

export const migrationsDirectory = new URL("../db/migrations/", import.meta.url);

function isMigrationModule(file: string): boolean {
  return file.endsWith(".js") || (file.endsWith(".ts") && !file.endsWith(".d.ts"));
}

export async function newestMigrationName(directory: URL): Promise<string | null> {
  const names = (await readdir(directory))
    .filter(isMigrationModule)
    .map((file) => file.slice(0, file.lastIndexOf(".")))
    .sort();
  return names.at(-1) ?? null;
}

const UNDEFINED_TABLE = "42P01";

function isMissingTable(err: unknown): boolean {
  return fieldOf(err, "code") === UNDEFINED_TABLE;
}

async function notReadyReason(db: Kysely<Database> | null): Promise<string | null> {
  if (!db) return "database not configured";
  try {
    const result = await sql<{ name: string }>`
      select name from kysely_migration order by name desc limit 1
    `.execute(db);
    const applied = result.rows[0]?.name ?? null;
    const expected = await newestMigrationName(migrationsDirectory);
    return applied === expected ? null : "migrations not up to date";
  } catch (err) {
    return isMissingTable(err) ? "migrations pending" : "database unavailable";
  }
}

function reportHealth() {
  return { status: "ok" };
}

export function registerHealthRoutes(app: FastifyInstance, db: Kysely<Database> | null): void {
  const reportReadiness = async (_request: FastifyRequest, reply: FastifyReply) => {
    const reason = await notReadyReason(db);
    if (reason === null) return { status: "ready" };
    return reply.code(503).send({ status: "not_ready", reason });
  };
  app.get("/health", reportHealth);
  app.get("/ready", reportReadiness);
}
