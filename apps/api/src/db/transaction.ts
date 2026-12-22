import type { ControlledTransaction } from "kysely";
import type { Database } from "./schema.js";

export type Trx = ControlledTransaction<Database>;

export async function rollbackQuietly(trx: Trx): Promise<void> {
  if (trx.isCommitted || trx.isRolledBack) return;
  await trx
    .rollback()
    .execute()
    .catch(() => undefined);
}
