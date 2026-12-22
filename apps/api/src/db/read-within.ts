import { sql, type Kysely, type Transaction } from "kysely";
import { DeadlineExpired } from "../http/busy.js";
import type { Database } from "./schema.js";

export const READ_LIMIT_MS = 5000;

const SHORTEST_LIMIT_MS = 1;

export type RenewLimit = () => Promise<void>;

export async function readWithin<T>(
  db: Kysely<Database>,
  limitMs: number,
  read: (trx: Transaction<Database>, renewLimit: RenewLimit) => Promise<T>,
  clock: () => number = () => performance.now(),
): Promise<T> {
  const endsAt = clock() + limitMs;
  return db
    .transaction()
    .setAccessMode("read only")
    .execute(async (trx) => {
      const renewLimit = async (): Promise<void> => {
        const leftMs = Math.floor(endsAt - clock());
        if (!(leftMs >= SHORTEST_LIMIT_MS)) throw new DeadlineExpired();
        await sql`select set_config('statement_timeout', ${String(leftMs)}, true)`.execute(trx);
      };
      await renewLimit();
      return read(trx, renewLimit);
    });
}
