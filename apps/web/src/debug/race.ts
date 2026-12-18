import {
  Appointment,
  SlotUnavailableProblem,
  type CreateAppointmentRequest,
  type RefusalReason,
} from "@app/contract";
import { apiFetch, type ApiResult } from "../api/client.js";
import type { Alternative } from "../booking/Alternatives.js";

export const RACE_MIN_REQUESTS = 2;
export const RACE_MAX_REQUESTS = 20;
export const RACE_DEFAULT_REQUESTS = 10;

const ALTERNATIVES_ASKED = { count: 3, withinDays: 7 } as const;
const CREATED = 201;
const CONFLICT = 409;
const BUSY = 503;
const NO_REQUEST_ID = "-";

export interface Refusal {
  requestId: string;
  reason: RefusalReason;
  alternatives: readonly Alternative[];
}

export interface RaceResult {
  created: number;
  refused: number;
  busy: number;
  other: number;
  entries: string[];
  refusals: Refusal[];
}

export function isRaceSize(n: number): boolean {
  return Number.isInteger(n) && n >= RACE_MIN_REQUESTS && n <= RACE_MAX_REQUESTS;
}

function newRunId(): string {
  return [...crypto.getRandomValues(new Uint8Array(4))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function requestFor(
  template: CreateAppointmentRequest,
  run: string,
  index: number,
): CreateAppointmentRequest {
  const number = String(index);
  return {
    ...template,
    vehicle: { identifiers: [{ type: "plate", value: `RACE${run}-${number}` }] },
    contact: { name: `Race ${number}`, email: `race-${run.toLowerCase()}-${number}@example.test` },
    alternatives: ALTERNATIVES_ASKED,
  };
}

function refusalOf(result: ApiResult<Appointment>): Refusal | null {
  if (result.ok || result.status !== CONFLICT) return null;
  const parsed = SlotUnavailableProblem.safeParse(result.problem);
  if (!parsed.success || parsed.data.code !== "SLOT_UNAVAILABLE") return null;
  return {
    requestId: parsed.data.requestId,
    reason: parsed.data.reason,
    alternatives: parsed.data.alternatives ?? [],
  };
}

export async function runRace(args: {
  n: number;
  template: CreateAppointmentRequest;
}): Promise<RaceResult> {
  if (!isRaceSize(args.n)) {
    throw new RangeError(
      `A race sends ${String(RACE_MIN_REQUESTS)} to ${String(RACE_MAX_REQUESTS)} requests, got ${String(args.n)}`,
    );
  }
  const run = newRunId();
  const results = await Promise.all(
    Array.from({ length: args.n }, (_, offset) =>
      apiFetch({
        method: "POST",
        path: "/api/appointments",
        schema: Appointment,
        body: requestFor(args.template, run, offset + 1),
        idempotencyKey: crypto.randomUUID(),
      }),
    ),
  );

  const outcome: RaceResult = {
    created: 0,
    refused: 0,
    busy: 0,
    other: 0,
    entries: [],
    refusals: [],
  };
  for (const result of results) {
    outcome.entries.push(result.requestId ?? NO_REQUEST_ID);
    const refusal = refusalOf(result);
    if (result.status === CREATED) outcome.created += 1;
    else if (refusal !== null) {
      outcome.refused += 1;
      outcome.refusals.push(refusal);
    } else if (result.status === BUSY) outcome.busy += 1;
    else outcome.other += 1;
  }
  return outcome;
}
