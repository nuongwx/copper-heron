import {
  Appointment,
  CreateAppointmentRequest,
  SlotUnavailableProblem,
  VehicleIdentifierType,
  type Dealership,
  type ErrorCode,
  type Problem,
  type RefusalReason,
} from "@app/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode, type SubmitEvent } from "react";
import { z } from "zod";
import { apiFetch, DEFAULT_TIMEOUT_MS, type ApiResult } from "../api/client.js";
import {
  appointmentQuery,
  availabilityQuery,
  isLocalDate,
  loadFailure,
  refreshBookings,
  serviceTypesQuery,
} from "../api/queries.js";
import { SEEDED_STAFF } from "../staff/seeded-staff.js";
import { staffStore, useSelectedStaffId } from "../staff/staff-store.js";
import {
  DATE_PLACEHOLDER,
  dateProblemOf,
  TIME_PLACEHOLDER,
  timeProblemOf,
} from "../time/local-input.js";
import { clockOf, datePartOf, localRange } from "../time/local-values.js";
import { Alternatives, refusalText, type Alternative } from "./Alternatives.js";
import { useIdempotencyKey } from "./use-idempotency-key.js";

const MAX_IDENTIFIERS = 5;
const ALTERNATIVES_ASKED = { count: 3, withinDays: 7 } as const;
const UNCONFIRMED = "We could not confirm this booking. Check the board before booking again.";

const statusHeadlines: Record<Appointment["status"], string> = {
  confirmed: "Booked",
  arrived: "Arrived",
  completed: "Completed",
  cancelled: "Cancelled",
};

function staffNameOf(staffId: string): string {
  return SEEDED_STAFF.find((staff) => staff.id === staffId)?.name ?? staffId;
}

const identifierTypeNames: Record<VehicleIdentifierType, string> = {
  vin: "VIN",
  chassis: "Chassis number",
  plate: "Plate",
  authority_issued: "Authority-issued number",
  other: "Other",
};

const clientWords: Partial<Record<ErrorCode, string>> = {
  IDEMPOTENCY_KEY_REUSED:
    "This request key was already used for a different booking. Submit again to send it fresh.",
};

const ruleFallbackWords: Partial<Record<ErrorCode, string>> = {
  OUTSIDE_HOURS: "The appointment does not fit inside the opening hours.",
  OFF_GRID: "The start is not on the slot grid.",
  OUTSIDE_WINDOW: "The start is outside the booking window: it is in the past or too far ahead.",
  DST_GAP: "That local time does not exist on this day, because the clocks go forward.",
  DST_OVERLAP: "That local time happens twice on this day, because the clocks go back.",
};

function ruleAnswerText(problem: Problem): string {
  const ownWords = clientWords[problem.code];
  if (ownWords !== undefined) return ownWords;
  if (problem.detail.trim() !== "") return problem.detail;
  return ruleFallbackWords[problem.code] ?? problem.detail;
}

const ServerFieldErrors = z.array(z.object({ path: z.string(), message: z.string() }));

interface IdentifierDraft {
  rowId: number;
  type: VehicleIdentifierType;
  value: string;
}

interface Draft {
  serviceTypeId: string | null;
  time: string;
  identifiers: IdentifierDraft[];
  name: string;
  email: string;
  phone: string;
  suggestAlternatives: boolean;
}

interface BookingFormState {
  dealershipId: string;
  serviceTypeId: string;
  date: string;
  time: string;
  identifiers: { type: VehicleIdentifierType; value: string }[];
  name: string;
  email: string;
  phone: string;
  suggestAlternatives: boolean;
}

type FieldErrors = Partial<Record<string, string>>;

type TypedKey = "date" | "time";

type Notice =
  | { kind: "invalid"; message: string; unplaced: string[] }
  | { kind: "unconfirmed" }
  | { kind: "refused"; reason: RefusalReason; alternatives: readonly Alternative[] | null }
  | { kind: "message"; message: string };

type Phase =
  | { kind: "editing"; notice: Notice | null; answeredFor: string | null }
  | { kind: "sending"; resend: boolean; retryingAs: string | null }
  | { kind: "booked"; appointment: Appointment }
  | { kind: "bookedUnreadable" };

type Stage = "open" | "sending" | "closed";

type FocusTarget = { kind: "outcome" } | { kind: "first-field" } | { kind: "field"; key: string };

interface FocusRequest {
  target: FocusTarget;
  serial: number;
}

const FOCUS_OUTCOME: FocusTarget = { kind: "outcome" };
const FOCUS_FIRST_FIELD: FocusTarget = { kind: "first-field" };

function fieldIdOf(baseId: string, key: string): string {
  return `${baseId}-${key.replace(/[^A-Za-z0-9]/g, "-")}`;
}

const fieldKeys = new Set([
  "date",
  "time",
  "serviceTypeId",
  "localStart",
  "contact",
  "contact.name",
  "contact.email",
  "contact.phone",
  "vehicle.identifiers",
]);

const identifierFieldKey = /^vehicle\.identifiers\[\d+\]\.(type|value)$/;

function emptyDraft(serviceTypeId: string | null, suggestAlternatives: boolean): Draft {
  return {
    serviceTypeId,
    time: "",
    identifiers: [{ rowId: 1, type: "plate", value: "" }],
    name: "",
    email: "",
    phone: "",
    suggestAlternatives,
  };
}

function formStateOf(
  draft: Draft,
  dealershipId: string,
  serviceTypeId: string,
  date: string,
): BookingFormState {
  return {
    dealershipId,
    serviceTypeId,
    date,
    time: draft.time,
    identifiers: draft.identifiers.map(({ type, value }) => ({ type, value })),
    name: draft.name,
    email: draft.email,
    phone: draft.phone,
    suggestAlternatives: draft.suggestAlternatives,
  };
}

function presentOrUndefined(value: string): string | undefined {
  return value.trim() === "" ? undefined : value;
}

function requestCandidateOf(state: BookingFormState) {
  return {
    dealershipId: state.dealershipId,
    serviceTypeId: state.serviceTypeId,
    localStart: `${state.date}T${state.time}`,
    vehicle: { identifiers: state.identifiers },
    contact: {
      name: state.name,
      email: presentOrUndefined(state.email),
      phone: presentOrUndefined(state.phone),
    },
    alternatives: state.suggestAlternatives ? ALTERNATIVES_ASKED : undefined,
  };
}

function pathKey(path: readonly PropertyKey[]): string {
  return path
    .map((segment, index) => {
      if (typeof segment === "number") return `[${String(segment)}]`;
      const name = String(segment);
      return index === 0 ? name : `.${name}`;
    })
    .join("");
}

function typedProblemsOf(state: BookingFormState): { key: TypedKey; message: string }[] {
  const problems: { key: TypedKey; message: string }[] = [];
  const dateProblem = dateProblemOf(state.date);
  const timeProblem = timeProblemOf(state.time);
  if (dateProblem !== undefined) problems.push({ key: "date", message: dateProblem });
  if (timeProblem !== undefined) problems.push({ key: "time", message: timeProblem });
  return problems;
}

function clientMessageOf(issue: z.core.$ZodIssue, key: string): string {
  if (key === "serviceTypeId") return "Pick a service type.";
  if (issue.code === "too_small" && issue.origin === "string") return "Required.";
  return issue.message;
}

function isPlaced(key: string): boolean {
  return fieldKeys.has(key) || identifierFieldKey.test(key);
}

function fieldOrderOf(identifierCount: number): [string, string][] {
  const identifierFields = Array.from(
    { length: identifierCount },
    (_, index): [string, string][] => {
      const typeKey = `vehicle.identifiers[${String(index)}].type`;
      const valueKey = `vehicle.identifiers[${String(index)}].value`;
      return [
        [typeKey, typeKey],
        [valueKey, valueKey],
      ];
    },
  ).flat();
  return [
    ["serviceTypeId", "serviceTypeId"],
    ["date", "date"],
    ["localStart", "date"],
    ["time", "time"],
    ...identifierFields,
    ["vehicle.identifiers", "vehicle.identifiers[0].value"],
    ["contact.name", "contact.name"],
    ["contact", "contact.email"],
    ["contact.email", "contact.email"],
    ["contact.phone", "contact.phone"],
  ];
}

function firstInvalidFieldOf(errors: FieldErrors, identifierCount: number): string | null {
  const found = fieldOrderOf(identifierCount).find(([errorKey]) => errors[errorKey] !== undefined);
  return found === undefined ? null : found[1];
}

function invalidOutcome(
  entries: readonly { key: string; message: string }[],
  message: string,
): { errors: FieldErrors; notice: Notice } {
  const errors: FieldErrors = {};
  const unplaced: string[] = [];
  for (const entry of entries) {
    if (isPlaced(entry.key)) errors[entry.key] ??= entry.message;
    else unplaced.push(`${entry.key === "" ? "Request" : entry.key}: ${entry.message}`);
  }
  return { errors, notice: { kind: "invalid", message, unplaced } };
}

function problemOf(result: ApiResult<Appointment>): Problem | null {
  return result.ok ? null : result.problem;
}

function answerOutcome(result: ApiResult<Appointment>): { errors: FieldErrors; notice: Notice } {
  const problem = problemOf(result);
  const plain = (message: string) => ({
    errors: {},
    notice: { kind: "message", message } as const,
  });
  if (result.status === 0) return { errors: {}, notice: { kind: "unconfirmed" } };
  if (result.status === 409) {
    const slot = SlotUnavailableProblem.safeParse(problem);
    if (slot.success) {
      return {
        errors: {},
        notice: {
          kind: "refused",
          reason: slot.data.reason,
          alternatives: slot.data.alternatives ?? null,
        },
      };
    }
    if (problem?.code === "VEHICLE_AMBIGUOUS") {
      return plain("These identifiers match more than one vehicle. Add or correct the VIN.");
    }
  }
  if (result.status === 422 && problem !== null) {
    return plain(ruleAnswerText(problem));
  }
  if (result.status === 400) {
    const listed = ServerFieldErrors.safeParse(problem?.errors);
    const entries = listed.success
      ? listed.data.map((error) => ({ key: error.path, message: error.message }))
      : [{ key: "", message: problem?.detail ?? "The request was refused." }];
    return invalidOutcome(entries, "The server refused some fields. Check the marked fields.");
  }
  if (result.status === 404) return plain("The dealership or service type was not found.");
  if (result.status === 401) return plain("The selected staff member was not recognised.");
  if (result.status === 503) return plain("Busy, try again.");
  if (result.status >= 500) {
    return plain(
      "The server could not finish this booking. Try again: the retry is sent as the same request.",
    );
  }
  return plain(`Unexpected answer from the server (${String(result.status)}).`);
}

function refreshesBoard(result: ApiResult<Appointment>): boolean {
  return (
    result.status === 0 || (result.status === 409 && problemOf(result)?.code === "SLOT_UNAVAILABLE")
  );
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

interface FieldErrorProps {
  id: string;
  message: string | undefined;
}

function FieldError({ id, message }: FieldErrorProps) {
  if (message === undefined) return null;
  return (
    <p id={id} className="field-error">
      {message}
    </p>
  );
}

export interface FormSelection {
  serviceTypeId: string;
  time: string;
}

export interface BookingFormProps {
  dealerships: readonly Dealership[];
  dealership: Dealership;
  date: string;
  onDealershipChange: (dealershipId: string) => void;
  onDateChange: (date: string) => void;
  onSelectionChange?: (selection: FormSelection) => void;
  onSendingChange?: (sending: boolean) => void;
  timeoutMs?: number;
}

export function BookingForm({
  dealerships,
  dealership,
  date,
  onDealershipChange,
  onDateChange,
  onSelectionChange,
  onSendingChange,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: BookingFormProps) {
  const queryClient = useQueryClient();
  const baseId = useId();
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(null, false));
  const [phase, setPhase] = useState<Phase>({ kind: "editing", notice: null, answeredFor: null });
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const stage = useRef<Stage>("open");
  const outcomeRef = useRef<HTMLDivElement>(null);
  const firstFieldRef = useRef<HTMLSelectElement>(null);
  const lifetime = useRef<AbortController | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (focusRequest === null) return;
    const { target } = focusRequest;
    if (target.kind === "first-field") {
      firstFieldRef.current?.focus();
      return;
    }
    if (target.kind === "field") {
      document.getElementById(fieldIdOf(baseId, target.key))?.focus();
      return;
    }
    const outcome = outcomeRef.current;
    if (outcome === null) return;
    outcome.scrollIntoView({ block: "nearest" });
    outcome.focus({ preventScroll: true });
  }, [focusRequest]);

  function requestFocus(target: FocusTarget): void {
    setFocusRequest((current) => ({ target, serial: (current?.serial ?? 0) + 1 }));
  }

  const serviceTypes = useQuery(serviceTypesQuery(dealership.id));
  const offered = serviceTypes.data ?? [];
  const serviceTypeId =
    offered.find((serviceType) => serviceType.id === draft.serviceTypeId)?.id ??
    offered.at(0)?.id ??
    "";
  const availability = useQuery({
    ...availabilityQuery(dealership.id, serviceTypeId, date),
    enabled: serviceTypeId !== "" && isLocalDate(date),
  });

  useEffect(() => {
    onSelectionChange?.({ serviceTypeId, time: draft.time });
  }, [onSelectionChange, serviceTypeId, draft.time]);

  const formState = formStateOf(draft, dealership.id, serviceTypeId, date);
  const keys = useIdempotencyKey(formState);
  const selectedStaffId = useSelectedStaffId();

  const madeAppointment = phase.kind === "booked" ? phase.appointment : null;
  const shownQuery = useQuery({
    ...appointmentQuery(madeAppointment?.id ?? ""),
    enabled: false,
    initialData: madeAppointment ?? undefined,
    staleTime: Infinity,
  });
  const shownAppointment = madeAppointment === null ? null : (shownQuery.data ?? madeAppointment);

  const sending = phase.kind === "sending";
  const closed = phase.kind === "booked" || phase.kind === "bookedUnreadable";
  const locked = sending || closed;

  useEffect(() => {
    onSendingChange?.(sending);
    return () => {
      onSendingChange?.(false);
    };
  }, [onSendingChange, sending]);

  const retryHint =
    !locked && keys.keptStaffId !== null && keys.keptStaffId !== selectedStaffId
      ? `The unconfirmed earlier attempt will be retried as ${staffNameOf(keys.keptStaffId)}. Change the form to start a new booking as ${staffNameOf(selectedStaffId)}.`
      : null;

  const idOf = (key: string) => fieldIdOf(baseId, key);
  const errorIdOf = (key: string) => `${idOf(key)}-error`;
  const invalidProps = (...keys: string[]) => {
    const marked = keys.filter((key) => fieldErrors[key] !== undefined);
    return marked.length === 0
      ? {}
      : { "aria-invalid": true, "aria-describedby": marked.map(errorIdOf).join(" ") };
  };

  function update(change: Partial<Draft>): void {
    setDraft((current) => ({ ...current, ...change }));
  }

  function markTyped(key: TypedKey, problem: string | undefined): void {
    setFieldErrors((current) => ({ ...current, [key]: problem }));
  }

  function changeDate(typed: string): void {
    onDateChange(typed);
    if (fieldErrors.date !== undefined) markTyped("date", dateProblemOf(typed));
  }

  function changeTime(typed: string): void {
    update({ time: typed });
    if (fieldErrors.time !== undefined) markTyped("time", timeProblemOf(typed));
  }

  function updateIdentifier(rowId: number, change: Partial<IdentifierDraft>): void {
    setDraft((current) => ({
      ...current,
      identifiers: current.identifiers.map((row) =>
        row.rowId === rowId ? { ...row, ...change } : row,
      ),
    }));
  }

  function addIdentifier(): void {
    setDraft((current) => {
      if (current.identifiers.length >= MAX_IDENTIFIERS) return current;
      const rowId = Math.max(...current.identifiers.map((row) => row.rowId)) + 1;
      return {
        ...current,
        identifiers: [...current.identifiers, { rowId, type: "plate", value: "" }],
      };
    });
  }

  function removeIdentifier(rowId: number): void {
    setDraft((current) =>
      current.identifiers.length <= 1
        ? current
        : { ...current, identifiers: current.identifiers.filter((row) => row.rowId !== rowId) },
    );
  }

  async function send(state: BookingFormState): Promise<void> {
    if (stage.current !== "open") return;
    const typedProblems = typedProblemsOf(state);
    const parsed = CreateAppointmentRequest.safeParse(requestCandidateOf(state));
    if (!parsed.success || typedProblems.length > 0) {
      const requestProblems = parsed.success
        ? []
        : parsed.error.issues
            .map((issue) => {
              const key = pathKey(issue.path);
              return { key, message: clientMessageOf(issue, key) };
            })
            .filter((problem) => problem.key !== "localStart");
      const outcome = invalidOutcome(
        [...typedProblems, ...requestProblems],
        "Check the marked fields.",
      );
      setFieldErrors(outcome.errors);
      setPhase({ kind: "editing", notice: outcome.notice, answeredFor: null });
      const firstInvalid = firstInvalidFieldOf(outcome.errors, state.identifiers.length);
      requestFocus(firstInvalid === null ? FOCUS_OUTCOME : { kind: "field", key: firstInvalid });
      return;
    }

    stage.current = "sending";
    setFieldErrors({});
    const { key: idempotencyKey, staffId, kept } = keys.keyFor(state, staffStore.getSnapshot());
    const retryingAs = staffNameOf(staffId);
    setPhase({ kind: "sending", resend: false, retryingAs: kept ? retryingAs : null });
    requestFocus(FOCUS_OUTCOME);
    const signal = lifetime.current?.signal ?? new AbortController().signal;
    const unmounted = () => signal.aborted;
    const post = () =>
      apiFetch({
        method: "POST",
        path: "/api/appointments",
        schema: Appointment,
        body: parsed.data,
        idempotencyKey,
        staffId,
        timeoutMs,
        signal,
      });

    let result = await post();
    if (unmounted()) return;
    if (result.status === 0) {
      setPhase({ kind: "sending", resend: true, retryingAs });
      result = await post();
      if (unmounted()) return;
    }
    keys.settle(result.status);

    if (isSuccess(result.status)) {
      stage.current = "closed";
      if (result.ok)
        queryClient.setQueryData(appointmentQuery(result.data.id).queryKey, result.data);
      setPhase(
        result.ok ? { kind: "booked", appointment: result.data } : { kind: "bookedUnreadable" },
      );
      requestFocus(FOCUS_OUTCOME);
      refreshBookings(queryClient);
      return;
    }
    stage.current = "open";
    const outcome = answerOutcome(result);
    setFieldErrors(outcome.errors);
    setPhase({ kind: "editing", notice: outcome.notice, answeredFor: JSON.stringify(state) });
    requestFocus(FOCUS_OUTCOME);
    if (refreshesBoard(result)) refreshBookings(queryClient);
  }

  function onSubmit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    void staffStore.keepWhile(() => send(formState));
  }

  function pickAlternative(localStart: string): void {
    if (stage.current !== "open") return;
    const pickedDate = datePartOf(localStart);
    const pickedTime = clockOf(localStart);
    update({ time: pickedTime });
    if (pickedDate !== date) onDateChange(pickedDate);
    void staffStore.keepWhile(() => send({ ...formState, date: pickedDate, time: pickedTime }));
  }

  function startNewBooking(): void {
    stage.current = "open";
    setDraft(emptyDraft(serviceTypeId === "" ? null : serviceTypeId, draft.suggestAlternatives));
    setFieldErrors({});
    setPhase({ kind: "editing", notice: null, answeredFor: null });
    requestFocus(FOCUS_FIRST_FIELD);
  }

  const serviceNameOf = (id: string) =>
    offered.find((serviceType) => serviceType.id === id)?.name ?? "Unknown service type";

  let announcement: ReactNode = null;
  if (phase.kind === "sending") {
    if (phase.resend) {
      announcement = `No answer yet. Sending the same booking once more, retrying as ${phase.retryingAs ?? ""}…`;
    } else {
      announcement =
        phase.retryingAs === null ? "Booking…" : `Booking… retrying as ${phase.retryingAs}.`;
    }
  } else if (phase.kind === "booked") {
    const headline = shownAppointment ?? phase.appointment;
    announcement = `${statusHeadlines[headline.status]} ${localRange(headline.localStart, headline.localEnd)} on ${datePartOf(headline.localStart)}.`;
  } else if (phase.kind === "bookedUnreadable") {
    announcement =
      "The booking was made, but its details could not be read. The board has been refreshed: check it there.";
  } else if (phase.notice?.kind === "invalid") {
    announcement = (
      <>
        {phase.notice.message}
        {phase.notice.unplaced.length > 0 && (
          <ul>
            {phase.notice.unplaced.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </>
    );
  } else if (phase.notice?.kind === "unconfirmed") {
    announcement = UNCONFIRMED;
  } else if (phase.notice?.kind === "refused") {
    announcement = refusalText(phase.notice.reason);
  } else if (phase.notice?.kind === "message") {
    announcement = phase.notice.message;
  }

  const tone =
    shownAppointment?.status === "cancelled"
      ? "neutral"
      : phase.kind === "booked" || phase.kind === "bookedUnreadable"
        ? "success"
        : phase.kind === "editing" && phase.notice !== null
          ? "warning"
          : "neutral";

  return (
    <div className="booking">
      <form className="booking-form" aria-label="New booking" noValidate onSubmit={onSubmit}>
        <div className="field">
          <label htmlFor={idOf("dealership")}>Dealership</label>
          <select
            ref={firstFieldRef}
            id={idOf("dealership")}
            value={dealership.id}
            disabled={locked}
            onChange={(event) => {
              onDealershipChange(event.target.value);
            }}
          >
            {dealerships.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
          <p className="hint">Times are local to {dealership.timeZone}.</p>
        </div>

        <div className="field">
          <label htmlFor={idOf("serviceTypeId")}>Service type</label>
          <select
            id={idOf("serviceTypeId")}
            value={serviceTypeId}
            disabled={locked}
            onChange={(event) => {
              update({ serviceTypeId: event.target.value });
            }}
            {...invalidProps("serviceTypeId")}
          >
            {offered.map((serviceType) => (
              <option key={serviceType.id} value={serviceType.id}>
                {serviceType.name}
              </option>
            ))}
          </select>
          {serviceTypes.isError && (
            <p className="field-error">
              Could not load service types. {loadFailure(serviceTypes.error)}
            </p>
          )}
          <FieldError id={errorIdOf("serviceTypeId")} message={fieldErrors.serviceTypeId} />
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor={idOf("date")}>Date</label>
            <input
              id={idOf("date")}
              type="text"
              className="local-date"
              placeholder={DATE_PLACEHOLDER}
              autoComplete="off"
              spellCheck={false}
              value={date}
              disabled={locked}
              onChange={(event) => {
                changeDate(event.target.value);
              }}
              onBlur={() => {
                if (date !== "") markTyped("date", dateProblemOf(date));
              }}
              {...invalidProps("date", "localStart")}
            />
            <FieldError id={errorIdOf("date")} message={fieldErrors.date} />
          </div>
          <div className="field">
            <label htmlFor={idOf("time")}>Start time</label>
            <input
              id={idOf("time")}
              type="text"
              className="local-time"
              placeholder={TIME_PLACEHOLDER}
              autoComplete="off"
              spellCheck={false}
              value={draft.time}
              disabled={locked}
              onChange={(event) => {
                changeTime(event.target.value);
              }}
              onBlur={() => {
                if (draft.time !== "") markTyped("time", timeProblemOf(draft.time));
              }}
              {...invalidProps("time", "localStart")}
            />
            <FieldError id={errorIdOf("time")} message={fieldErrors.time} />
          </div>
        </div>
        <FieldError id={errorIdOf("localStart")} message={fieldErrors.localStart} />

        <fieldset className="free-starts" disabled={locked}>
          <legend>Free starts</legend>
          {availability.isPending && availability.fetchStatus !== "idle" && (
            <p className="hint">Loading free starts…</p>
          )}
          {availability.isError && (
            <p className="field-error">
              Could not load free starts. {loadFailure(availability.error)}
            </p>
          )}
          {availability.data?.starts.length === 0 && (
            <p className="hint">No free starts on this day. A time can still be typed above.</p>
          )}
          {availability.data !== undefined && availability.data.starts.length > 0 && (
            <ul className="chip-list">
              {availability.data.starts.map((start) => (
                <li key={start.localTime}>
                  <button
                    type="button"
                    className="chip"
                    aria-pressed={draft.time === start.localTime}
                    title={`${String(start.capacity)} free`}
                    disabled={locked}
                    onClick={() => {
                      changeTime(start.localTime);
                    }}
                  >
                    {start.localTime}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </fieldset>

        <fieldset className="identifiers" disabled={locked}>
          <legend>Vehicle identifiers</legend>
          {draft.identifiers.map((row, index) => {
            const number = String(index + 1);
            const typeKey = `vehicle.identifiers[${String(index)}].type`;
            const valueKey = `vehicle.identifiers[${String(index)}].value`;
            return (
              <div className="identifier-row" key={row.rowId}>
                <div className="field">
                  <label htmlFor={idOf(typeKey)}>Identifier {number} type</label>
                  <select
                    id={idOf(typeKey)}
                    value={row.type}
                    disabled={locked}
                    onChange={(event) => {
                      const parsedType = VehicleIdentifierType.safeParse(event.target.value);
                      if (parsedType.success)
                        updateIdentifier(row.rowId, { type: parsedType.data });
                    }}
                    {...invalidProps(typeKey)}
                  >
                    {VehicleIdentifierType.options.map((type) => (
                      <option key={type} value={type}>
                        {identifierTypeNames[type]}
                      </option>
                    ))}
                  </select>
                  <FieldError id={errorIdOf(typeKey)} message={fieldErrors[typeKey]} />
                </div>
                <div className="field grow">
                  <label htmlFor={idOf(valueKey)}>Identifier {number} value</label>
                  <input
                    id={idOf(valueKey)}
                    value={row.value}
                    autoComplete="off"
                    disabled={locked}
                    onChange={(event) => {
                      updateIdentifier(row.rowId, { value: event.target.value });
                    }}
                    {...invalidProps(valueKey)}
                  />
                  <FieldError id={errorIdOf(valueKey)} message={fieldErrors[valueKey]} />
                </div>
                <button
                  type="button"
                  className="quiet remove"
                  aria-label={`Remove identifier ${number}`}
                  disabled={locked || draft.identifiers.length <= 1}
                  onClick={() => {
                    removeIdentifier(row.rowId);
                  }}
                >
                  ✕
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="quiet"
            disabled={locked || draft.identifiers.length >= MAX_IDENTIFIERS}
            onClick={addIdentifier}
          >
            Add identifier
          </button>
          <FieldError
            id={errorIdOf("vehicle.identifiers")}
            message={fieldErrors["vehicle.identifiers"]}
          />
        </fieldset>

        <fieldset
          className="contact"
          disabled={locked}
          aria-describedby={fieldErrors.contact === undefined ? undefined : errorIdOf("contact")}
        >
          <legend>Contact</legend>
          <div className="field">
            <label htmlFor={idOf("contact.name")}>Name</label>
            <input
              id={idOf("contact.name")}
              value={draft.name}
              autoComplete="off"
              disabled={locked}
              onChange={(event) => {
                update({ name: event.target.value });
              }}
              {...invalidProps("contact.name")}
            />
            <FieldError id={errorIdOf("contact.name")} message={fieldErrors["contact.name"]} />
          </div>
          <div className="contact-pair">
            <div className="field">
              <label htmlFor={idOf("contact.email")}>Email</label>
              <input
                id={idOf("contact.email")}
                type="email"
                value={draft.email}
                autoComplete="off"
                disabled={locked}
                onChange={(event) => {
                  update({ email: event.target.value });
                }}
                {...invalidProps("contact.email")}
              />
              <FieldError id={errorIdOf("contact.email")} message={fieldErrors["contact.email"]} />
            </div>
            <div className="field">
              <label htmlFor={idOf("contact.phone")}>Phone</label>
              <input
                id={idOf("contact.phone")}
                type="tel"
                value={draft.phone}
                autoComplete="off"
                disabled={locked}
                onChange={(event) => {
                  update({ phone: event.target.value });
                }}
                {...invalidProps("contact.phone")}
              />
              <FieldError id={errorIdOf("contact.phone")} message={fieldErrors["contact.phone"]} />
            </div>
          </div>
          <FieldError id={errorIdOf("contact")} message={fieldErrors.contact} />
        </fieldset>

        <div className="field checkbox">
          <input
            id={idOf("alternatives")}
            type="checkbox"
            checked={draft.suggestAlternatives}
            disabled={locked}
            onChange={(event) => {
              update({ suggestAlternatives: event.target.checked });
            }}
          />
          <label htmlFor={idOf("alternatives")}>Suggest other times if this one is not free</label>
        </div>

        <button
          type="submit"
          className="primary"
          disabled={locked}
          aria-describedby={retryHint === null ? undefined : idOf("retry-hint")}
        >
          Book
        </button>
        {retryHint !== null && (
          <p id={idOf("retry-hint")} className="hint retry-hint">
            {retryHint}
          </p>
        )}
      </form>

      <div
        ref={outcomeRef}
        className="outcome"
        role="group"
        aria-label="Booking outcome"
        tabIndex={-1}
      >
        <div className={`announcement ${tone}`} role="status" aria-live="polite">
          {announcement}
        </div>

        {phase.kind === "editing" &&
          phase.notice?.kind === "refused" &&
          phase.answeredFor === JSON.stringify(formState) && (
            <Alternatives
              alternatives={phase.notice.alternatives}
              date={date}
              disabled={locked}
              onPick={pickAlternative}
            />
          )}

        {shownAppointment !== null && (
          <BookingMade
            appointment={shownAppointment}
            serviceName={serviceNameOf(shownAppointment.serviceTypeId)}
          />
        )}

        {closed && (
          <button type="button" className="primary" onClick={startNewBooking}>
            New booking
          </button>
        )}
      </div>
    </div>
  );
}

interface BookingMadeProps {
  appointment: Appointment;
  serviceName: string;
}

function BookingMade({ appointment, serviceName }: BookingMadeProps) {
  const headingId = useId();
  return (
    <div className="booking-facts" role="group" aria-labelledby={headingId}>
      <h3 id={headingId}>Booking made</h3>
      <dl>
        <dt>Date</dt>
        <dd>{datePartOf(appointment.localStart)}</dd>
        <dt>Time</dt>
        <dd>{localRange(appointment.localStart, appointment.localEnd)}</dd>
        <dt>Service type</dt>
        <dd>{serviceName}</dd>
        <dt>Bay</dt>
        <dd>{appointment.bay.name}</dd>
        <dt>Technician</dt>
        <dd>{appointment.technician.displayName}</dd>
        <dt>Status</dt>
        <dd>{appointment.status}</dd>
      </dl>
    </div>
  );
}
