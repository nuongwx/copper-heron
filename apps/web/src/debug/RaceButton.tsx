import { LocalTime, type CreateAppointmentRequest, type Dealership } from "@app/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import {
  availabilityQuery,
  isLocalDate,
  loadFailure,
  refreshBookings,
  serviceTypesQuery,
} from "../api/queries.js";
import { clockOf, datePartOf } from "../time/local-values.js";
import {
  isRaceSize,
  RACE_DEFAULT_REQUESTS,
  RACE_MAX_REQUESTS,
  RACE_MIN_REQUESTS,
  runRace,
  type RaceResult,
} from "./race.js";

export const SIX_CONNECTIONS_NOTE =
  "Browsers open at most 6 connections to one host over HTTP/1.1, so some of these requests wait in the browser before reaching the server. The race script sends them all at once.";

export interface RaceTarget {
  dealership: Dealership;
  serviceTypeId: string;
  date: string;
  time: string;
}

type RaceState =
  | { kind: "idle" }
  | { kind: "running"; size: number; capacity: number | null }
  | { kind: "done"; capacity: number; target: RaceTarget; result: RaceResult }
  | { kind: "failed"; message: string };

function isReady(target: RaceTarget | null): target is RaceTarget {
  return (
    target !== null &&
    target.serviceTypeId !== "" &&
    isLocalDate(target.date) &&
    LocalTime.safeParse(target.time).success
  );
}

function templateOf(target: RaceTarget): CreateAppointmentRequest {
  return {
    dealershipId: target.dealership.id,
    serviceTypeId: target.serviceTypeId,
    localStart: `${target.date}T${target.time}`,
    vehicle: { identifiers: [{ type: "plate", value: "RACE" }] },
    contact: { name: "Race" },
  };
}

function failureOf(error: unknown): string {
  return error instanceof Error ? loadFailure(error) : "The race could not run.";
}

export interface RaceButtonProps {
  target: RaceTarget | null;
}

export function RaceButton({ target }: RaceButtonProps) {
  const queryClient = useQueryClient();
  const headingId = useId();
  const sizeId = useId();
  const sizeErrorId = useId();
  const [size, setSize] = useState(String(RACE_DEFAULT_REQUESTS));
  const [state, setState] = useState<RaceState>({ kind: "idle" });
  const running = useRef(false);
  const serviceTypes = useQuery({
    ...serviceTypesQuery(target?.dealership.id ?? ""),
    enabled: target !== null,
  });

  const n = Number(size);
  const sizeValid = size.trim() !== "" && isRaceSize(n);
  const ready = isReady(target);
  const busy = state.kind === "running";
  const serviceName =
    serviceTypes.data?.find((serviceType) => serviceType.id === target?.serviceTypeId)?.name ??
    "Unknown service type";

  async function run(chosen: RaceTarget, requests: number): Promise<void> {
    if (running.current) return;
    running.current = true;
    setState({ kind: "running", size: requests, capacity: null });
    try {
      const availability = await queryClient.query({
        ...availabilityQuery(chosen.dealership.id, chosen.serviceTypeId, chosen.date),
        staleTime: 0,
      });
      const capacity =
        availability.starts.find((start) => start.localTime === chosen.time)?.capacity ?? 0;
      setState({ kind: "running", size: requests, capacity });
      const result = await runRace({ n: requests, template: templateOf(chosen) });
      setState({ kind: "done", capacity, target: chosen, result });
      refreshBookings(queryClient);
    } catch (error) {
      setState({ kind: "failed", message: `The race could not run. ${failureOf(error)}` });
    } finally {
      running.current = false;
    }
  }

  let status = "";
  if (state.kind === "running") {
    status =
      state.capacity === null
        ? "Checking capacity…"
        : `Capacity ${String(state.capacity)}. Sending ${String(state.size)} requests…`;
  } else if (state.kind === "failed") {
    status = state.message;
  }

  return (
    <section className="race" aria-labelledby={headingId}>
      <h3 id={headingId}>Race</h3>
      <p className="hint">
        {ready
          ? `${target.dealership.name} · ${serviceName} · ${target.date} ${target.time} (${target.dealership.timeZone})`
          : "Pick a service type, date and start time in the booking form."}
      </p>
      <div className="race-controls">
        <div className="field">
          <label htmlFor={sizeId}>Number of requests</label>
          <input
            id={sizeId}
            type="number"
            inputMode="numeric"
            min={RACE_MIN_REQUESTS}
            max={RACE_MAX_REQUESTS}
            step={1}
            value={size}
            disabled={busy}
            aria-invalid={sizeValid ? undefined : true}
            aria-describedby={sizeValid ? undefined : sizeErrorId}
            onChange={(event) => {
              setSize(event.target.value);
            }}
          />
        </div>
        <button
          type="button"
          className="primary"
          disabled={!ready || !sizeValid || busy}
          onClick={() => {
            if (ready && sizeValid) void run(target, n);
          }}
        >
          Run race
        </button>
      </div>
      {!sizeValid && (
        <p id={sizeErrorId} className="field-error">
          Enter a whole number from {String(RACE_MIN_REQUESTS)} to {String(RACE_MAX_REQUESTS)}.
        </p>
      )}
      <p className="hint">{SIX_CONNECTIONS_NOTE}</p>
      <div className="race-status" role="status" aria-live="polite">
        {status}
      </div>
      {state.kind === "done" && (
        <RaceSummary capacity={state.capacity} target={state.target} result={state.result} />
      )}
    </section>
  );
}

interface RaceSummaryProps {
  capacity: number;
  target: RaceTarget;
  result: RaceResult;
}

function verdictOf(capacity: number, created: number): { pass: boolean; text: string } {
  if (capacity < 1) {
    return { pass: false, text: "No pass mark: this start had no free capacity." };
  }
  if (created === capacity) return { pass: true, text: "Pass: created equals capacity." };
  return {
    pass: false,
    text: `Not a pass: created ${String(created)}, capacity ${String(capacity)}.`,
  };
}

function startLabel(localStart: string, date: string): string {
  return datePartOf(localStart) === date
    ? clockOf(localStart)
    : `${datePartOf(localStart)} ${clockOf(localStart)}`;
}

function RaceSummary({ capacity, target, result }: RaceSummaryProps) {
  const baseId = useId();
  const refusedHeadingId = `${baseId}-refusals-heading`;
  const verdict = verdictOf(capacity, result.created);
  const counts = [
    { term: `Capacity at ${target.time}`, value: capacity, key: "capacity" },
    { term: "created", value: result.created, key: "created" },
    { term: "refused", value: result.refused, key: "refused" },
    { term: "busy", value: result.busy, key: "busy" },
    { term: "other", value: result.other, key: "other" },
  ];

  return (
    <div className="race-result" role="group" aria-label="Race result">
      <dl className="race-counts">
        {counts.map(({ term, value, key }) => (
          <div key={key}>
            <dt id={`${baseId}-count-${key}`}>{term}</dt>
            <dd aria-labelledby={`${baseId}-count-${key}`}>{String(value)}</dd>
          </div>
        ))}
      </dl>
      <p className={verdict.pass ? "race-verdict pass" : "race-verdict"}>
        {verdict.pass && <span aria-hidden="true">✓ </span>}
        {verdict.text}
      </p>
      {result.refusals.length > 0 && (
        <>
          <h4 id={refusedHeadingId}>Refused requests</h4>
          <ul className="race-refusals" aria-labelledby={refusedHeadingId} tabIndex={0}>
            {result.refusals.map((refusal, index) => (
              <li key={`${String(index)}-${refusal.requestId}`}>
                <code>{refusal.requestId}</code> {refusal.reason}:{" "}
                {refusal.alternatives.length === 0
                  ? "no alternatives"
                  : refusal.alternatives
                      .map((alternative) => startLabel(alternative.localStart, target.date))
                      .join(", ")}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
