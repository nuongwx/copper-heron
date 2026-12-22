import type { Kysely } from "kysely";
import { READ_LIMIT_MS, readWithin } from "../db/read-within.js";
import type { Database } from "../db/schema.js";
import type { StaffDirectory } from "../http/stand-in-staff.js";

export function createStaffDirectory(
  db: Kysely<Database>,
  limitMs: number = READ_LIMIT_MS,
): StaffDirectory {
  return {
    async find(staffId) {
      const rows = await readWithin(db, limitMs, (trx) =>
        trx
          .selectFrom("staff_member as s")
          .leftJoin("staff_dealership as sd", (join) =>
            join
              .onRef("sd.staff_id", "=", "s.id")
              .onRef("sd.dealer_group_id", "=", "s.dealer_group_id"),
          )
          .select(["s.id", "s.dealer_group_id", "s.display_name", "sd.dealership_id"])
          .where("s.id", "=", staffId)
          .orderBy("sd.dealership_id")
          .execute(),
      );
      const first = rows.at(0);
      if (first === undefined) return null;
      return {
        id: first.id,
        dealerGroupId: first.dealer_group_id,
        displayName: first.display_name,
        dealershipIds: rows.flatMap((row) =>
          row.dealership_id === null ? [] : [row.dealership_id],
        ),
      };
    },
  };
}
