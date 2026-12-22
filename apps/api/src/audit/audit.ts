import type { Transaction } from "kysely";
import type { Database } from "../db/schema.js";

export interface AuditEntry {
  dealerGroupId: string;
  actorStaffId: string;
  channel: "staff";
  requestId: string;
  entityType: string;
  entityId: string;
  action: string;
  changes: Record<string, unknown>;
  customerIds: string[];
}

export async function writeAudit(trx: Transaction<Database>, entry: AuditEntry): Promise<void> {
  await trx
    .insertInto("audit_entry")
    .values({
      dealer_group_id: entry.dealerGroupId,
      actor_staff_id: entry.actorStaffId,
      channel: entry.channel,
      request_id: entry.requestId,
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      action: entry.action,
      changes: JSON.stringify(entry.changes),
      customer_ids: entry.customerIds,
    })
    .execute();
}
