import {
  errorStatus,
  Problem,
  type Appointment,
  type CreateAppointmentRequest,
  type ErrorCode,
  type RefusalReason,
} from "@app/contract";
import type { Kysely } from "kysely";
import { writeAudit } from "../audit/audit.js";
import type { Config } from "../config.js";
import type { Database } from "../db/schema.js";
import { rollbackQuietly, type Trx } from "../db/transaction.js";
import { fieldOf, sqlStateOf } from "../error-fields.js";
import { drawRetryAfterSeconds, isBusyError, type RetryAfterSeconds } from "../http/busy.js";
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
import { resolveLocalStart, type LocalStartResult } from "../time/local-time.js";
import { ALTERNATIVES_RESERVE_MS, findAlternatives, type Alternative } from "./alternatives.js";
import { findAppointmentRow, toAppointment } from "./appointment-view.js";
import { candidates, freePairs, type FreeResources } from "./day-model.js";
import { liveBookingsOfVehicle, loadDayResources, type DayContext } from "./day-repo.js";
import { Deadline } from "./deadline.js";
import { identityLockKeys, takeDealershipLock, takeIdentityLocks, waitForLock } from "./locks.js";
import { classifyRefusal, refusalDetails } from "./refusal.js";
import { requestHash } from "./request-hash.js";
import {
  checkBookingTime,
  staffWindow,
  type OutsideHoursCause,
  type TimeRuleRefusal,
} from "./time-rules.js";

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

export type BookProblemStatus = 400 | 404 | 409 | 422 | 503;

type BookProblemCode = {
  [Code in ErrorCode]: (typeof errorStatus)[Code] extends BookProblemStatus ? Code : never;
}[ErrorCode];

export type BookReply =
  { status: 201; body: Appointment } | { status: BookProblemStatus; body: Problem };

export type BookResult = BookReply & {
  replayed: boolean;
  retryAfterSeconds?: RetryAfterSeconds;
  deadlockRetried: boolean;
  refusedVehicleId?: string | null;
};

interface Answer {
  reply: BookReply;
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

type RuleRefusal =
  TimeRuleRefusal | { code: Extract<LocalStartResult, { ok: false }>["code"] | "NOT_FOUND" };

type RuleCode = RuleRefusal["code"];

type Attempt =
  | { kind: "created"; appointmentId: string }
  | { kind: "refused"; reason: RefusalReason; vehicleId: string | null }
  | { kind: "ambiguous" }
  | { kind: "rule"; refusal: RuleRefusal };

interface Pair {
  bayId: string;
  technicianId: string;
}

type Placement =
  | { kind: "placed"; appointmentId: string; pair: Pair }
  | { kind: "conflict" }
  | { kind: "vehicle_busy" };

const EXCLUSION_VIOLATION = "23P01";
const VEHICLE_OVERLAP_CONSTRAINT = "appointment_vehicle_no_overlap";
const DEADLOCK_DETECTED = "40P01";
const CHANNEL = "staff";
const STAFF_MIN_LEAD_MINUTES = 0;

const PROBLEM_STATUSES: readonly BookProblemStatus[] = [400, 404, 409, 422, 503];

const ruleDetails: Record<Exclude<RuleCode, "OUTSIDE_HOURS">, string> = {
  DST_GAP: "The local start does not exist in the dealership's time zone",
  DST_OVERLAP: "The local start happens twice in the dealership's time zone",
  OUTSIDE_WINDOW: "The start is outside the booking window",
  OFF_GRID: "The start is not on the slot grid",
  NOT_FOUND: "Service type not offered at this dealership",
};

const outsideHoursDetails: Record<OutsideHoursCause, string> = {
  closed_day: "The dealership is closed on that day.",
  closure: "The dealership is closed for part or all of that time.",
  opening_hours: "The appointment does not fit the opening hours",
};

function ruleDetail(refusal: RuleRefusal): string {
  return refusal.code === "OUTSIDE_HOURS"
    ? outsideHoursDetails[refusal.cause]
    : ruleDetails[refusal.code];
}

function isBookProblemStatus(status: number): status is BookProblemStatus {
  return PROBLEM_STATUSES.some((candidate) => candidate === status);
}

function outcomeOf(code: BookProblemCode): BookingOutcome {
  return code === "NOT_FOUND" ? "not_found" : "rule_violation";
}

function problemFor(
  run: Run,
  code: BookProblemCode,
  detail: string,
  extensions?: Record<string, unknown>,
): BookReply {
  return {
    status: errorStatus[code],
    body: problemBody(code, detail, run.cmd.requestId, extensions),
  };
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
  code: BookProblemCode,
  detail: string,
  extensions?: Record<string, unknown>,
): Promise<BookReply> {
  const status = errorStatus[code];
  const problem = problemBody(code, detail, run.cmd.requestId, extensions);
  return { status, body: Problem.parse(await storeAnswer(trx, run, status, problem)) };
}

async function answerRule(trx: Trx, run: Run, refusal: RuleRefusal): Promise<Answer> {
  const reply = await storedProblem(trx, run, refusal.code, ruleDetail(refusal));
  return { reply, replayed: false, commit: true, outcome: outcomeOf(refusal.code) };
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
    const reply = problemFor(
      run,
      "IDEMPOTENCY_KEY_REUSED",
      "The key was already used with a different request",
    );
    return { reply, replayed: false, commit: false, outcome: "invalid" };
  }
  if (stored.response_status !== 201) {
    if (!isBookProblemStatus(stored.response_status)) {
      throw new Error("Stored response status is not a booking answer");
    }
    return {
      reply: { status: stored.response_status, body: Problem.parse(stored.response_body) },
      replayed: true,
      commit: false,
      outcome: "replayed",
    };
  }
  const appointmentId = String(stored.response_body.appointmentId);
  const row = await findAppointmentRow(trx, appointmentId);
  if (row === undefined || !staff.dealershipIds.includes(row.dealership_id)) {
    const reply = problemFor(run, "NOT_FOUND", "Dealership not found");
    return { reply, replayed: false, commit: false, outcome: "not_found" };
  }
  return {
    reply: { status: 201, body: toAppointment(row) },
    replayed: true,
    commit: false,
    outcome: "replayed",
  };
}

function timeRuleViolation(run: Run, slot: Slot, day: DayContext): TimeRuleRefusal | null {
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
  const overlapping = await liveBookingsOfVehicle(
    trx,
    vehicleId,
    slot.start.toInstant(),
    slot.end.toInstant(),
  );
  return overlapping.length > 0;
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
        const vehicleBusy = fieldOf(err, "constraint") === VEHICLE_OVERLAP_CONSTRAINT;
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
  if (fresh === null) return { kind: "rule", refusal: { code: "NOT_FOUND" } };
  const violation = timeRuleViolation(run, slot, fresh);
  if (violation !== null) return { kind: "rule", refusal: violation };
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
      reply: { status: 201, body: toAppointment(row) },
      replayed: false,
      commit: true,
      outcome: "created",
    };
  }
  if (attempt.kind === "rule") return answerRule(trx, run, attempt.refusal);
  if (attempt.kind === "ambiguous") {
    const reply = await storedProblem(
      trx,
      run,
      "VEHICLE_AMBIGUOUS",
      "The vehicle identifiers match more than one vehicle",
    );
    return {
      reply,
      replayed: false,
      commit: true,
      outcome: "refused",
      refusal: "vehicle_ambiguous",
    };
  }
  const reply = await storedProblem(trx, run, "SLOT_UNAVAILABLE", refusalDetails[attempt.reason], {
    reason: attempt.reason,
    ...(alternatives === undefined ? {} : { alternatives }),
  });
  return {
    reply,
    replayed: false,
    commit: true,
    outcome: "refused",
    refusal: attempt.reason,
    refusedVehicleId: attempt.vehicleId,
  };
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
      window: staffWindow(run.now, slot.day.dealership.timeZone, slot.day.dealership.horizonDays),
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
  const reply = problemFor(run, "VALIDATION_FAILED", "Request validation failed", {
    errors: [{ path: "contact.phone", message: "Not a valid phone number" }],
  });
  return { reply, replayed: false, commit: false, outcome: "invalid" };
}

async function decide(trx: Trx, run: Run): Promise<Answer> {
  const { staff, request } = run.cmd;
  await run.deadline.applyTo(trx);
  const claimed = await waitForLock("idempotency", () => claimKey(trx, run));
  if (!claimed) return replayStored(trx, run);

  if (!staff.dealershipIds.includes(request.dealershipId)) {
    const reply = await storedProblem(trx, run, "NOT_FOUND", "Dealership not found");
    return { reply, replayed: false, commit: true, outcome: "not_found" };
  }
  const day = await loadDayResources(trx, {
    dealershipId: request.dealershipId,
    serviceTypeId: request.serviceTypeId,
    date: Temporal.PlainDateTime.from(request.localStart).toPlainDate(),
  });
  if (day === null) return answerRule(trx, run, { code: "NOT_FOUND" });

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
  if (!resolved.ok) return answerRule(trx, run, { code: resolved.code });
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
  const reply = problemFor(run, "RESOURCE_BUSY", "Busy, retry shortly");
  const retryAfterSeconds = drawRetryAfterSeconds(run.deps.random);
  return { ...reply, replayed: false, retryAfterSeconds, deadlockRetried };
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
          ...answer.reply,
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
