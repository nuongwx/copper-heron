import { Kysely, PostgresDialect } from "kysely";
import type pg from "pg";
import { recordDb } from "../http/timing-context.js";
import type { Database } from "./schema.js";

export function createDb(pool: pg.Pool): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    log(event) {
      recordDb(event.queryDurationMillis);
    },
  });
}
