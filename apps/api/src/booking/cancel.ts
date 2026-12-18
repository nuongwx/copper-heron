import { errorStatus, type Appointment, type Problem } from "@app/contract";
import { sql, type ControlledTransaction } from "kysely";
import { writeAudit } from "../audit/audit.js";
import type { Database } from "../db/schema.js";
import { isBusyError } from "../http/busy.js";
import { problemBody } from "../http/problem.js";
import type { StaffMember } from "../http/stand-in-staff.js";
import { findAppointmentRow, toAppointment } from "./appointment-view.js";
import type { BookDeps } from "./book.js";
import { Deadline } from "./deadline.js";

export interface CancelCommand {
  staff: StaffMember;
  appointmentId: string;
  reason: string;
  requestId: string;
}

type CancelProblemCode = "NOT_FOUND" | "STATE_CHANGED" | "RESOURCE_BUSY";

export type CancelResult =
  | { status: 200; body: Appointment }
  | {
      status: (typeof errorStatus)[CancelProblemCode];
      body: Problem;
      retryAfterSeconds?: 1 | 2;
    };

type Trx = ControlledTransaction<Database>;

const CHANNEL = "staff";

function problemResult(
  cmd: CancelCommand,
  code: CancelProblemCode,
  detail: string,
  retryAfterSeconds?: 1 | 2,
): CancelResult {
  const status = errorStatus[code];
  const body = problemBody(code, detail, cmd.requestId);
  return retryAfterSeconds === undefined ? { status, body } : { status, body, retryAfterSeconds };
}

async function cancelConfirmed(
  trx: Trx,
  cmd: CancelCommand,
): Promise<{ id: string; dealer_group_id: string } | undefined> {
  return trx
    .updateTable("appointment")
    .set({ status: "cancelled" })
    .where("id", "=", cmd.appointmentId)
    .where("status", "=", "confirmed")
    .where(sql<boolean>`dealership_id = any(${cmd.staff.dealershipIds}::uuid[])`)
    .returning(["id", "dealer_group_id"])
    .executeTakeFirst();
}

async function recordCancellation(
  trx: Trx,
  deps: BookDeps,
  cmd: CancelCommand,
  dealerGroupId: string,
): Promise<void> {
  await trx
    .insertInto("appointment_cancellation")
    .values({
      appointment_id: cmd.appointmentId,
      dealer_group_id: dealerGroupId,
      reason: cmd.reason,
      cancelled_by_staff_id: cmd.staff.id,
      cancelled_at: deps.clock.now().toString(),
    })
    .execute();
  const parties = await trx
    .selectFrom("appointment_party")
    .select("customer_id")
    .where("appointment_id", "=", cmd.appointmentId)
    .orderBy("customer_id")
    .execute();
  await writeAudit(trx, {
    dealerGroupId,
    actorStaffId: cmd.staff.id,
    channel: CHANNEL,
    requestId: cmd.requestId,
    entityType: "appointment",
    entityId: cmd.appointmentId,
    action: "appointment.cancelled",
    changes: { from: "confirmed", to: "cancelled" },
    customerIds: parties.map((party) => party.customer_id),
  });
}

async function decide(
  trx: Trx,
  deps: BookDeps,
  cmd: CancelCommand,
  deadline: Deadline,
): Promise<CancelResult> {
  const cancelled = await cancelConfirmed(trx, cmd);
  if (cancelled !== undefined) {
    await deadline.applyTo(trx);
    await recordCancellation(trx, deps, cmd, cancelled.dealer_group_id);
  }
  const row = await findAppointmentRow(trx, cmd.appointmentId);
  if (row === undefined || !cmd.staff.dealershipIds.includes(row.dealership_id)) {
    return problemResult(cmd, "NOT_FOUND", "Appointment not found");
  }
  if (row.status !== "cancelled") {
    return problemResult(cmd, "STATE_CHANGED", `The appointment is ${row.status}`);
  }
  return { status: 200, body: toAppointment(row) };
}

async function rollbackQuietly(trx: Trx): Promise<void> {
  if (trx.isCommitted || trx.isRolledBack) return;
  await trx
    .rollback()
    .execute()
    .catch(() => undefined);
}

export async function cancel(deps: BookDeps, cmd: CancelCommand): Promise<CancelResult> {
  const deadline = new Deadline(
    () => performance.now(),
    deps.config.bookingDeadlineMs,
    deps.config.lockWaitMs,
  );
  let trx: Trx | undefined;
  try {
    trx = await deps.db.startTransaction().setIsolationLevel("read committed").execute();
    await deadline.applyTo(trx);
    const result = await decide(trx, deps, cmd, deadline);
    if (result.status === 200) await trx.commit().execute();
    else await trx.rollback().execute();
    return result;
  } catch (err) {
    if (trx !== undefined) await rollbackQuietly(trx);
    if (!isBusyError(err)) throw err;
    return problemResult(cmd, "RESOURCE_BUSY", "Busy, retry shortly", deps.random() < 0.5 ? 1 : 2);
  }
}
