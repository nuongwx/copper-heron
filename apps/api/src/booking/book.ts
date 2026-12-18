import type {
  Appointment,
  CreateAppointmentRequest,
  ErrorCode,
  Problem,
  RefusalReason,
} from "@app/contract";
import type { ControlledTransaction, Kysely } from "kysely";
import { writeAudit } from "../audit/audit.js";
import type { Config } from "../config.js";
import type { Database } from "../db/schema.js";
import { isBusyError } from "../http/busy.js";
import { problemBody } from "../http/problem.js";
import type { StaffMember } from "../http/stand-in-staff.js";
import {
  findOrCreateCustomer,
  findOrCreateVehicle,
  type NormalisedIdentifier,
} from "../people/find-or-create.js";
import { normaliseEmail, normaliseIdentifier, normalisePhone } from "../people/normalise.js";
import { metrics, type BookingOutcome, type RefusalMetricReason } from "../telemetry/metrics.js";
import { withSpan } from "../telemetry/spans.js";
import type { Clock } from "../time/clock.js";
import { resolveLocalStart } from "../time/local-time.js";
import { ALTERNATIVES_RESERVE_MS, findAlternatives, type Alternative } from "./alternatives.js";
import { findAppointmentRow, toAppointment } from "./appointment-view.js";
import { candidates, freePairs, type FreeResources } from "./day-model.js";
import { loadDayResources, type DayContext } from "./day-repo.js";
import { Deadline } from "./deadline.js";
import { identityLockKeys, takeDealershipLock, takeIdentityLocks, waitForLock } from "./locks.js";
import { classifyRefusal } from "./refusal.js";
import { requestHash } from "./request-hash.js";
import { checkBookingTime, type TimeRuleViolation } from "./time-rules.js";

export interface BookDeps {
  db: Kysely<Database>;
  clock: Clock;
  config: Config;
  random: () => number;
}

export interface BookCommand {
  staff: StaffMember;
  idempotencyKey: string;
  request: CreateAppointmentRequest;
  requestId: string;
}

export interface BookResult {
  status: number;
  body: Appointment | Problem;
  replayed: boolean;
  retryAfterSeconds?: 1 | 2;
  deadlockRetried: boolean;
  refusedVehicleId?: string | null;
}

interface Answer {
  status: number;
  body: Appointment | Problem;
  replayed: boolean;
  commit: boolean;
  outcome: BookingOutcome;
  refusal?: RefusalMetricReason;
  refusedVehicleId?: string | null;
}

interface Run {
  deps: BookDeps;
  cmd: BookCommand;
  now: Temporal.Instant;
  deadline: Deadline;
  hash: string;
}

interface Slot {
  day: DayContext;
  start: Temporal.ZonedDateTime;
  end: Temporal.ZonedDateTime;
  email: string | null;
  phone: string | null;
  identifiers: NormalisedIdentifier[];
}

type Attempt =
  | { kind: "created"; appointmentId: string }
  | { kind: "refused"; reason: RefusalReason; vehicleId: string | null }
  | { kind: "ambiguous" }
  | { kind: "rule"; code: ErrorCode };

type Trx = ControlledTransaction<Database>;

interface Pair {
  bayId: string;
  technicianId: string;
}

type Placement =
  | { kind: "placed"; appointmentId: string; pair: Pair }
  | { kind: "conflict" }
  | { kind: "vehicle_busy" };

const LIVE_STATUSES = ["confirmed", "arrived", "completed"] as const;
const EXCLUSION_VIOLATION = "23P01";
const VEHICLE_OVERLAP_CONSTRAINT = "appointment_vehicle_no_overlap";
const DEADLOCK_DETECTED = "40P01";
const CHANNEL = "staff";
const STAFF_MIN_LEAD_MINUTES = 0;

const ruleDetails: Partial<Record<ErrorCode, string>> = {
  DST_GAP: "The local start does not exist in the dealership's time zone",
  DST_OVERLAP: "The local start happens twice in the dealership's time zone",
  OUTSIDE_WINDOW: "The start is outside the booking window",
  OFF_GRID: "The start is not on the slot grid",
  OUTSIDE_HOURS: "The appointment does not fit the opening hours",
  NOT_FOUND: "Service type not offered at this dealership",
};

function sqlStateOf(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function constraintOf(err: unknown): unknown {
  return err instanceof Error ? (err as { constraint?: unknown }).constraint : undefined;
}

function outcomeOf(code: ErrorCode): BookingOutcome {
  return code === "NOT_FOUND" ? "not_found" : "rule_violation";
}

function problemFor(
  run: Run,
  code: ErrorCode,
  detail: string,
  extensions?: Record<string, unknown>,
) {
  return problemBody(code, detail, run.cmd.requestId, extensions);
}

async function claimKey(trx: Trx, run: Run): Promise<boolean> {
  const inserted = await trx
    .insertInto("idempotency_key")
    .values({
      caller_id: run.cmd.staff.id,
      key: run.cmd.idempotencyKey,
      request_hash: run.hash,
      response_status: 0,
      response_body: "{}",
    })
    .onConflict((oc) => oc.columns(["caller_id", "key"]).doNothing())
    .returning("key")
    .executeTakeFirst();
  return inserted !== undefined;
}

async function storeAnswer(
  trx: Trx,
  run: Run,
  status: number,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const row = await trx
    .updateTable("idempotency_key")
    .set({ response_status: status, response_body: JSON.stringify(body) })
    .where("caller_id", "=", run.cmd.staff.id)
    .where("key", "=", run.cmd.idempotencyKey)
    .returning("response_body")
    .executeTakeFirstOrThrow();
  return row.response_body;
}

async function storedProblem(
  trx: Trx,
  run: Run,
  code: ErrorCode,
  detail: string,
  extensions?: Record<string, unknown>,
): Promise<Problem> {
  const problem = problemFor(run, code, detail, extensions);
  return (await storeAnswer(trx, run, problem.status, problem)) as Problem;
}

async function answerRule(trx: Trx, run: Run, code: ErrorCode): Promise<Answer> {
  const body = await storedProblem(trx, run, code, ruleDetails[code] ?? "Request refused");
  return { status: body.status, body, replayed: false, commit: true, outcome: outcomeOf(code) };
}

async function replayStored(trx: Trx, run: Run): Promise<Answer> {
  const { staff, idempotencyKey } = run.cmd;
  const stored = await trx
    .selectFrom("idempotency_key")
    .select(["request_hash", "response_status", "response_body"])
    .where("caller_id", "=", staff.id)
    .where("key", "=", idempotencyKey)
    .executeTakeFirstOrThrow();
  if (stored.request_hash !== run.hash) {
    const body = problemFor(
      run,
      "IDEMPOTENCY_KEY_REUSED",
      "The key was already used with a different request",
    );
    return { status: body.status, body, replayed: false, commit: false, outcome: "invalid" };
  }
  if (stored.response_status !== 201) {
    return {
      status: stored.response_status,
      body: stored.response_body as Problem,
      replayed: true,
      commit: false,
      outcome: "replayed",
    };
  }
  const appointmentId = String(stored.response_body.appointmentId);
  const row = await findAppointmentRow(trx, appointmentId);
  if (row === undefined || !staff.dealershipIds.includes(row.dealership_id)) {
    const body = problemFor(run, "NOT_FOUND", "Dealership not found");
    return { status: body.status, body, replayed: false, commit: false, outcome: "not_found" };
  }
  return {
    status: 201,
    body: toAppointment(row),
    replayed: true,
    commit: false,
    outcome: "replayed",
  };
}

function timeRuleViolation(run: Run, slot: Slot, day: DayContext): TimeRuleViolation | null {
  return checkBookingTime({
    start: slot.start,
    durationMinutes: day.serviceType.durationMinutes,
    hours: day.hours,
    closures: day.res.closures,
    slotMinutes: day.dealership.slotMinutes,
    channel: CHANNEL,
    onlineMinLeadMinutes: STAFF_MIN_LEAD_MINUTES,
    horizonDays: day.dealership.horizonDays,
    now: run.now,
  });
}

async function vehicleBusy(trx: Trx, vehicleId: string, slot: Slot): Promise<boolean> {
  const overlapping = await trx
    .selectFrom("appointment")
    .select("id")
    .where("vehicle_id", "=", vehicleId)
    .where("status", "in", LIVE_STATUSES)
    .where("starts_at", "<", slot.end.toInstant().toString())
    .where("ends_at", ">", slot.start.toInstant().toString())
    .limit(1)
    .executeTakeFirst();
  return overlapping !== undefined;
}

async function lockVehicle(trx: Trx, run: Run, vehicleId: string): Promise<void> {
  await run.deadline.applyTo(trx);
  await waitForLock("vehicle", () =>
    trx.selectFrom("vehicle").select("id").where("id", "=", vehicleId).forNoKeyUpdate().execute(),
  );
}

function randomTieBreak(free: FreeResources, random: () => number) {
  const rank = new Map<string, number>();
  for (const id of [...free.bays, ...free.technicians]) rank.set(id, random());
  return (a: string, b: string) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
}

async function insertFirstFree(
  trx: Trx,
  run: Run,
  slot: Slot,
  vehicleId: string,
  pairs: Pair[],
): Promise<Placement> {
  const { dealership, serviceType } = slot.day;
  for (const pair of pairs) {
    const attributes = { "bay.id": pair.bayId, "technician.id": pair.technicianId };
    const placement = await withSpan<Placement>("booking.candidate", attributes, async (span) => {
      await run.deadline.applyTo(trx);
      const candidate = await trx.savepoint("candidate").execute();
      try {
        const row = await trx
          .insertInto("appointment")
          .values({
            dealer_group_id: dealership.dealerGroupId,
            dealership_id: dealership.id,
            service_type_id: serviceType.id,
            vehicle_id: vehicleId,
            bay_id: pair.bayId,
            technician_id: pair.technicianId,
            local_start: run.cmd.request.localStart,
            time_zone: dealership.timeZone,
            starts_at: slot.start.toInstant().toString(),
            ends_at: slot.end.toInstant().toString(),
            status: "confirmed",
            channel: CHANNEL,
            created_by_staff_id: run.cmd.staff.id,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await candidate.releaseSavepoint("candidate").execute();
        span.setAttribute("outcome", "created");
        return { kind: "placed", appointmentId: row.id, pair };
      } catch (err) {
        if (sqlStateOf(err) !== EXCLUSION_VIOLATION) throw err;
        await candidate.rollbackToSavepoint("candidate").execute();
        const vehicleBusy = constraintOf(err) === VEHICLE_OVERLAP_CONSTRAINT;
        const outcome = vehicleBusy ? "vehicle_busy" : "conflict";
        span.setAttribute("outcome", outcome);
        return { kind: outcome };
      }
    });
    if (placement.kind !== "conflict") return placement;
  }
  return { kind: "conflict" };
}

async function recordBooking(
  trx: Trx,
  run: Run,
  slot: Slot,
  ids: { appointmentId: string; customerId: string; pair: Pair },
): Promise<void> {
  const { dealership, serviceType } = slot.day;
  const { request, staff, requestId } = run.cmd;
  await trx
    .insertInto("appointment_party")
    .values({
      appointment_id: ids.appointmentId,
      dealer_group_id: dealership.dealerGroupId,
      role: "contact",
      customer_id: ids.customerId,
    })
    .execute();
  await trx
    .insertInto("appointment_details_copy")
    .values({
      appointment_id: ids.appointmentId,
      contact_name: request.contact.name,
      contact_email: request.contact.email ?? null,
      contact_phone: request.contact.phone ?? null,
    })
    .execute();
  await trx
    .insertInto("appointment_vehicle_copy")
    .values(
      request.vehicle.identifiers.map((identifier, position) => ({
        appointment_id: ids.appointmentId,
        position,
        type: identifier.type,
        country: identifier.country ?? null,
        raw_value: identifier.value,
      })),
    )
    .execute();
  await writeAudit(trx, {
    dealerGroupId: dealership.dealerGroupId,
    actorStaffId: staff.id,
    channel: CHANNEL,
    requestId,
    entityType: "appointment",
    entityId: ids.appointmentId,
    action: "appointment.created",
    changes: {
      dealershipId: dealership.id,
      serviceTypeId: serviceType.id,
      bayId: ids.pair.bayId,
      technicianId: ids.pair.technicianId,
      localStart: request.localStart,
      timeZone: dealership.timeZone,
    },
    customerIds: [ids.customerId],
  });
}

async function attemptBooking(trx: Trx, run: Run, slot: Slot): Promise<Attempt> {
  const { dealership, serviceType } = slot.day;
  const { staff, request, requestId } = run.cmd;
  const dealerGroupId = dealership.dealerGroupId;
  await takeIdentityLocks(
    trx,
    identityLockKeys({
      dealerGroupId,
      email: slot.email,
      phone: slot.phone,
      identifiers: slot.identifiers,
    }),
    run.deadline,
  );
  const { customerId } = await findOrCreateCustomer(trx, {
    dealerGroupId,
    contact: request.contact,
    country: dealership.countryCode,
    staffId: staff.id,
    requestId,
  });
  const vehicle = await findOrCreateVehicle(trx, {
    dealerGroupId,
    identifiers: slot.identifiers,
    staffId: staff.id,
    requestId,
  });
  if ("ambiguous" in vehicle) return { kind: "ambiguous" };
  const knownVehicleId = vehicle.created ? null : vehicle.vehicleId;
  if (knownVehicleId !== null) {
    await lockVehicle(trx, run, knownVehicleId);
    if (await vehicleBusy(trx, knownVehicleId, slot)) {
      return { kind: "refused", reason: classifyRefusal(null, true), vehicleId: knownVehicleId };
    }
  }
  await takeDealershipLock(trx, dealership.id, run.deadline);
  await run.deadline.applyTo(trx);
  const fresh = await loadDayResources(trx, {
    dealershipId: dealership.id,
    serviceTypeId: serviceType.id,
    date: slot.start.toPlainDate(),
  });
  if (fresh === null) return { kind: "rule", code: "NOT_FOUND" };
  const violation = timeRuleViolation(run, slot, fresh);
  if (violation !== null) return { kind: "rule", code: violation };
  const free = freePairs(
    fresh.res,
    slot.start.toInstant(),
    slot.end.toInstant(),
    slot.start.toPlainTime(),
    slot.end.toPlainTime(),
  );
  const pairs = candidates(
    free,
    fresh.res.load,
    randomTieBreak(free, run.deps.random),
    run.deps.config.candidateCap,
  );
  const placedSlot = { ...slot, day: fresh };
  const placed = await insertFirstFree(trx, run, placedSlot, vehicle.vehicleId, pairs);
  if (placed.kind !== "placed") {
    const reason = classifyRefusal(free, placed.kind === "vehicle_busy");
    return { kind: "refused", reason, vehicleId: knownVehicleId };
  }
  await recordBooking(trx, run, placedSlot, { ...placed, customerId });
  return { kind: "created", appointmentId: placed.appointmentId };
}

async function answerAttempt(
  trx: Trx,
  run: Run,
  attempt: Attempt,
  alternatives?: Alternative[],
): Promise<Answer> {
  if (attempt.kind === "created") {
    await storeAnswer(trx, run, 201, { appointmentId: attempt.appointmentId });
    const row = await findAppointmentRow(trx, attempt.appointmentId);
    if (row === undefined) throw new Error("Created appointment is not readable");
    return {
      status: 201,
      body: toAppointment(row),
      replayed: false,
      commit: true,
      outcome: "created",
    };
  }
  if (attempt.kind === "rule") return answerRule(trx, run, attempt.code);
  if (attempt.kind === "ambiguous") {
    const body = await storedProblem(
      trx,
      run,
      "VEHICLE_AMBIGUOUS",
      "The vehicle identifiers match more than one vehicle",
    );
    return {
      status: body.status,
      body,
      replayed: false,
      commit: true,
      outcome: "refused",
      refusal: "vehicle_ambiguous",
    };
  }
  const body = await storedProblem(
    trx,
    run,
    "SLOT_UNAVAILABLE",
    "No bay and technician are free for that start",
    { reason: attempt.reason, ...(alternatives === undefined ? {} : { alternatives }) },
  );
  return {
    status: body.status,
    body,
    replayed: false,
    commit: true,
    outcome: "refused",
    refusal: attempt.reason,
    refusedVehicleId: attempt.vehicleId,
  };
}

function latestBookableDate(run: Run, slot: Slot): Temporal.PlainDate {
  const { timeZone, horizonDays } = slot.day.dealership;
  return run.now.toZonedDateTimeISO(timeZone).toPlainDate().add({ days: horizonDays });
}

async function suggestAlternatives(
  trx: Trx,
  run: Run,
  slot: Slot,
  vehicleId: string | null,
): Promise<Alternative[] | undefined> {
  const asked = run.cmd.request.alternatives;
  if (asked === undefined) return undefined;
  if (run.deadline.remainingMs() < ALTERNATIVES_RESERVE_MS) return [];
  let found: Alternative[] = [];
  const altsPoint = await trx.savepoint("alts").execute();
  try {
    found = await findAlternatives(trx, {
      dealershipId: slot.day.dealership.id,
      serviceTypeId: slot.day.serviceType.id,
      requested: Temporal.PlainDateTime.from(run.cmd.request.localStart),
      count: asked.count,
      withinDays: asked.withinDays,
      now: run.now,
      latestDate: latestBookableDate(run, slot),
      vehicleId,
      deadline: run.deadline,
      onFound: (soFar) => {
        found = soFar;
      },
    });
    await altsPoint.releaseSavepoint("alts").execute();
  } catch (err) {
    if (!isBusyError(err)) throw err;
    await altsPoint.rollbackToSavepoint("alts").execute();
  }
  return found;
}

async function placeBooking(trx: Trx, run: Run, slot: Slot): Promise<Answer> {
  const attemptPoint = await trx.savepoint("attempt").execute();
  const attempt = await attemptBooking(trx, run, slot);
  if (attempt.kind === "created") return answerAttempt(trx, run, attempt);
  await attemptPoint.rollbackToSavepoint("attempt").execute();
  await run.deadline.applyTo(trx);
  const alternatives =
    attempt.kind === "refused"
      ? await suggestAlternatives(trx, run, slot, attempt.vehicleId)
      : undefined;
  return answerAttempt(trx, run, attempt, alternatives);
}

function invalidPhone(run: Run): Answer {
  const body = problemFor(run, "VALIDATION_FAILED", "Request validation failed", {
    errors: [{ path: "contact.phone", message: "Not a valid phone number" }],
  });
  return { status: body.status, body, replayed: false, commit: false, outcome: "invalid" };
}

async function decide(trx: Trx, run: Run): Promise<Answer> {
  const { staff, request } = run.cmd;
  await run.deadline.applyTo(trx);
  const claimed = await waitForLock("idempotency", () => claimKey(trx, run));
  if (!claimed) return replayStored(trx, run);

  if (!staff.dealershipIds.includes(request.dealershipId)) {
    const body = await storedProblem(trx, run, "NOT_FOUND", "Dealership not found");
    return { status: body.status, body, replayed: false, commit: true, outcome: "not_found" };
  }
  const day = await loadDayResources(trx, {
    dealershipId: request.dealershipId,
    serviceTypeId: request.serviceTypeId,
    date: Temporal.PlainDateTime.from(request.localStart).toPlainDate(),
  });
  if (day === null) return answerRule(trx, run, "NOT_FOUND");

  const email = request.contact.email === undefined ? null : normaliseEmail(request.contact.email);
  const phone =
    request.contact.phone === undefined
      ? null
      : normalisePhone(request.contact.phone, day.dealership.countryCode);
  if (request.contact.phone !== undefined && phone === null) return invalidPhone(run);
  const identifiers = request.vehicle.identifiers.map((identifier) => ({
    ...identifier,
    normalised: normaliseIdentifier(identifier.value),
  }));

  const resolved = resolveLocalStart(request.localStart, day.dealership.timeZone);
  if (!resolved.ok) return answerRule(trx, run, resolved.code);
  const slot: Slot = {
    day,
    start: resolved.start,
    end: resolved.start.add({ minutes: day.serviceType.durationMinutes }),
    email,
    phone,
    identifiers,
  };
  const violation = timeRuleViolation(run, slot, day);
  if (violation !== null) return answerRule(trx, run, violation);
  return placeBooking(trx, run, slot);
}

async function rollbackQuietly(trx: Trx): Promise<void> {
  if (trx.isCommitted || trx.isRolledBack) return;
  await trx
    .rollback()
    .execute()
    .catch(() => undefined);
}

async function transact(run: Run): Promise<Answer> {
  return withSpan("booking.transaction", {}, async () => {
    const trx = await run.deps.db.startTransaction().setIsolationLevel("read committed").execute();
    try {
      const answer = await decide(trx, run);
      if (answer.commit) await trx.commit().execute();
      else await trx.rollback().execute();
      return answer;
    } catch (err) {
      await rollbackQuietly(trx);
      throw err;
    }
  });
}

function busy(run: Run, deadlockRetried: boolean): BookResult {
  const body = problemFor(run, "RESOURCE_BUSY", "Busy, retry shortly");
  const retryAfterSeconds = run.deps.random() < 0.5 ? 1 : 2;
  return { status: body.status, body, replayed: false, retryAfterSeconds, deadlockRetried };
}

export async function book(deps: BookDeps, cmd: BookCommand): Promise<BookResult> {
  const started = performance.now();
  const run: Run = {
    deps,
    cmd,
    now: deps.clock.now(),
    deadline: new Deadline(
      () => performance.now(),
      deps.config.bookingDeadlineMs,
      deps.config.lockWaitMs,
    ),
    hash: requestHash(cmd.request, deps.config.requestHashSecret),
  };
  let outcome: BookingOutcome = "error";
  let deadlockRetried = false;
  try {
    for (;;) {
      try {
        const answer = await transact(run);
        outcome = answer.outcome;
        if (answer.refusal !== undefined) {
          metrics.bookingRefusals.add(1, { reason: answer.refusal });
        }
        return {
          status: answer.status,
          body: answer.body,
          replayed: answer.replayed,
          deadlockRetried,
          ...(answer.refusedVehicleId === undefined
            ? {}
            : { refusedVehicleId: answer.refusedVehicleId }),
        };
      } catch (err) {
        const deadlock = sqlStateOf(err) === DEADLOCK_DETECTED;
        if (deadlock && !deadlockRetried) {
          deadlockRetried = true;
          metrics.deadlockRetries.add(1);
          continue;
        }
        if (!deadlock && !isBusyError(err)) throw err;
        outcome = "busy";
        return busy(run, deadlockRetried);
      }
    }
  } finally {
    metrics.bookingAttempts.add(1, { outcome });
    metrics.bookingDurationSeconds.record((performance.now() - started) / 1000);
  }
}
