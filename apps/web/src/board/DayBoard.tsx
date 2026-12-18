import {
  Appointment,
  CancelRequest,
  type DayBoard as DayBoardData,
  type Dealership,
} from "@app/contract";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { apiFetch } from "../api/client.js";
import {
  appointmentQuery,
  availabilityQuery,
  dayBoardQuery,
  isLocalDate,
  loadFailure,
  refreshBookings,
  serviceTypesQuery,
} from "../api/queries.js";
import { DATE_PLACEHOLDER, dateProblemOf } from "../time/local-input.js";
import { clockAt, clockOf, datePartOf, localRange, minutesOf } from "../time/local-values.js";

type Axis = "bay" | "technician";

interface Column {
  id: string;
  name: string;
}

const CANCELLABLE_STATUS = "confirmed";
const LIVE_STATUSES: ReadonlySet<Appointment["status"]> = new Set([
  "confirmed",
  "arrived",
  "completed",
]);
const MINUTES_PER_DAY = 24 * 60;
const FALLBACK_SLOT_MINUTES = 15;

interface Span {
  start: number;
  end: number;
}

interface Block {
  firstRow: number;
  rowCount: number;
  appointments: Appointment[];
}

interface ColumnLayout {
  startingAt: Map<number, Block>;
  covered: Set<number>;
}

function columnsOf(board: DayBoardData, axis: Axis): Column[] {
  return axis === "bay"
    ? board.bays.map((bay) => ({ id: bay.id, name: bay.name }))
    : board.technicians.map((technician) => ({
        id: technician.id,
        name: technician.displayName,
      }));
}

function columnIdOf(appointment: Appointment, axis: Axis): string {
  return axis === "bay" ? appointment.bay.id : appointment.technician.id;
}

function otherResourceOf(appointment: Appointment, axis: Axis): string {
  return axis === "bay" ? appointment.technician.displayName : appointment.bay.name;
}

function spanOf(appointment: Appointment, date: string): Span {
  const start =
    datePartOf(appointment.localStart) < date ? 0 : minutesOf(clockOf(appointment.localStart));
  const end =
    datePartOf(appointment.localEnd) > date
      ? MINUTES_PER_DAY
      : minutesOf(clockOf(appointment.localEnd));
  return { start, end: Math.max(end, start) };
}

function gridRowsOf(span: Span, slotMinutes: number): number[] {
  const first = Math.floor(span.start / slotMinutes) * slotMinutes;
  const rows: number[] = [];
  for (let minute = first; minute < span.end; minute += slotMinutes) rows.push(minute);
  return rows.length === 0 ? [first] : rows;
}

function appointmentRowsOf(
  appointments: readonly Appointment[],
  date: string,
  slotMinutes: number,
): number[] {
  if (appointments.length === 0) return [];
  const spans = appointments.map((appointment) => spanOf(appointment, date));
  return gridRowsOf(
    {
      start: Math.min(...spans.map((span) => span.start)),
      end: Math.max(...spans.map((span) => span.end)),
    },
    slotMinutes,
  );
}

function freeStartRowsOf(freeStarts: readonly string[], slotMinutes: number): number[] {
  if (freeStarts.length === 0) return [];
  const minutes = freeStarts.map(minutesOf);
  return gridRowsOf({ start: Math.min(...minutes), end: Math.max(...minutes) + 1 }, slotMinutes);
}

function layoutOf(
  appointments: readonly Appointment[],
  date: string,
  firstRowMinute: number,
  slotMinutes: number,
): ColumnLayout {
  const placed = appointments
    .map((appointment) => {
      const span = spanOf(appointment, date);
      const firstRow = Math.floor((span.start - firstRowMinute) / slotMinutes);
      const endRow = Math.max(firstRow + 1, Math.ceil((span.end - firstRowMinute) / slotMinutes));
      return { appointment, firstRow, endRow };
    })
    .sort((a, b) => a.firstRow - b.firstRow || a.endRow - b.endRow);
  const blocks: { firstRow: number; endRow: number; appointments: Appointment[] }[] = [];
  for (const entry of placed) {
    const last = blocks.at(-1);
    if (last !== undefined && entry.firstRow < last.endRow) {
      last.endRow = Math.max(last.endRow, entry.endRow);
      last.appointments.push(entry.appointment);
    } else {
      blocks.push({
        firstRow: entry.firstRow,
        endRow: entry.endRow,
        appointments: [entry.appointment],
      });
    }
  }
  const startingAt = new Map<number, Block>();
  const covered = new Set<number>();
  for (const block of blocks) {
    startingAt.set(block.firstRow, {
      firstRow: block.firstRow,
      rowCount: block.endRow - block.firstRow,
      appointments: block.appointments,
    });
    for (let row = block.firstRow + 1; row < block.endRow; row += 1) covered.add(row);
  }
  return { startingAt, covered };
}

function cancelFailure(status: number): string {
  if (status === 0) return "No answer from the server. The board has been refreshed: check it.";
  if (status === 409) return "This appointment has already changed. The board has been refreshed.";
  if (status === 404) return "This appointment was not found.";
  if (status === 503) return "Busy, try again.";
  return `The server could not cancel it (${String(status)}).`;
}

interface CancelControlProps {
  appointment: Appointment;
  label: string;
  onDone: (message: string) => void;
}

type CancelFocus = "reason" | "cancel";

interface CancelFocusRequest {
  target: CancelFocus;
  serial: number;
}

function CancelControl({ appointment, label, onDone }: CancelControlProps) {
  const queryClient = useQueryClient();
  const reasonId = useId();
  const errorId = useId();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<CancelFocusRequest | null>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (focusRequest === null) return;
    if (focusRequest.target === "reason") reasonRef.current?.focus();
    else cancelButtonRef.current?.focus();
  }, [focusRequest]);

  function requestFocus(target: CancelFocus): void {
    setFocusRequest((current) => ({ target, serial: (current?.serial ?? 0) + 1 }));
  }

  if (!asking) {
    return (
      <button
        ref={cancelButtonRef}
        type="button"
        className="quiet"
        onClick={() => {
          setAsking(true);
          requestFocus("reason");
        }}
      >
        Cancel
      </button>
    );
  }

  async function confirm(): Promise<void> {
    const parsed = CancelRequest.safeParse({ reason });
    if (!parsed.success) {
      setError("Enter a reason.");
      requestFocus("reason");
      return;
    }
    setSending(true);
    setError(null);
    const result = await apiFetch({
      method: "POST",
      path: `/api/appointments/${encodeURIComponent(appointment.id)}/cancel`,
      schema: Appointment,
      body: parsed.data,
    });
    setSending(false);
    if (result.ok) {
      queryClient.setQueryData(appointmentQuery(result.data.id).queryKey, result.data);
      setAsking(false);
      onDone(`Cancelled ${label}.`);
    } else {
      setError(cancelFailure(result.status));
      requestFocus("reason");
    }
    refreshBookings(queryClient);
  }

  return (
    <form
      className="cancel-form"
      aria-label={`Cancel ${label}`}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void confirm();
      }}
    >
      <label htmlFor={reasonId}>Reason for cancelling</label>
      <input
        ref={reasonRef}
        id={reasonId}
        value={reason}
        disabled={sending}
        autoComplete="off"
        aria-invalid={error === null ? undefined : true}
        aria-describedby={error === null ? undefined : errorId}
        onChange={(event) => {
          setReason(event.target.value);
        }}
      />
      {error !== null && (
        <p id={errorId} className="field-error">
          {error}
        </p>
      )}
      <div className="cancel-actions">
        <button type="submit" className="danger" disabled={sending}>
          Confirm cancel
        </button>
        <button
          type="button"
          className="quiet"
          disabled={sending}
          onClick={() => {
            setAsking(false);
            setError(null);
            requestFocus("cancel");
          }}
        >
          Keep
        </button>
      </div>
    </form>
  );
}

interface AppointmentCardProps {
  appointment: Appointment;
  axis: Axis;
  serviceName: string;
  onCancelled: (message: string) => void;
}

function AppointmentCard({ appointment, axis, serviceName, onCancelled }: AppointmentCardProps) {
  const range = localRange(appointment.localStart, appointment.localEnd);
  return (
    <article
      className={`appointment status-${appointment.status}`}
      aria-label={`${range} ${serviceName}`}
    >
      <p className="appointment-time">{range}</p>
      <p className="appointment-service">{serviceName}</p>
      <p className="appointment-meta">{otherResourceOf(appointment, axis)}</p>
      <p className="appointment-status">{appointment.status}</p>
      {appointment.status === CANCELLABLE_STATUS && (
        <CancelControl
          appointment={appointment}
          label={`${range} ${serviceName}`}
          onDone={onCancelled}
        />
      )}
    </article>
  );
}

export interface DayBoardProps {
  dealerships: readonly Dealership[];
  dealership: Dealership;
  date: string;
  onDealershipChange: (dealershipId: string) => void;
  onDateChange: (date: string) => void;
  onCancelFinished?: () => void;
}

export function DayBoard({
  dealerships,
  dealership,
  date,
  onDealershipChange,
  onDateChange,
  onCancelFinished,
}: DayBoardProps) {
  const validDate = isLocalDate(date);
  const board = useQuery({ ...dayBoardQuery(dealership.id, date), enabled: validDate });
  const serviceTypes = useQuery(serviceTypesQuery(dealership.id));
  const emptyDay = board.data?.appointments.length === 0;
  const freeStarts = useQueries({
    queries: (serviceTypes.data ?? []).map((serviceType) => ({
      ...availabilityQuery(dealership.id, serviceType.id, date),
      enabled: emptyDay && validDate,
    })),
    combine: (results) => [
      ...new Set(
        results.flatMap((result) => result.data?.starts ?? []).map((start) => start.localTime),
      ),
    ],
  });
  const [axis, setAxis] = useState<Axis>("bay");
  const [announcement, setAnnouncement] = useState("");
  const axisName = useId();
  const dealershipFieldId = useId();
  const dateFieldId = useId();
  const dateErrorId = useId();
  const [checkingDate, setCheckingDate] = useState(false);
  const dateProblem = checkingDate ? dateProblemOf(date) : undefined;

  const serviceNameOf = (id: string) =>
    serviceTypes.data?.find((serviceType) => serviceType.id === id)?.name ?? "Service type";

  return (
    <div className="day-board">
      <div className="board-view">
        <div className="field">
          <label htmlFor={dealershipFieldId}>Board dealership</label>
          <select
            id={dealershipFieldId}
            value={dealership.id}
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
        </div>
        <div className="field">
          <label htmlFor={dateFieldId}>Board date</label>
          <input
            id={dateFieldId}
            type="text"
            className="local-date"
            placeholder={DATE_PLACEHOLDER}
            autoComplete="off"
            spellCheck={false}
            value={date}
            onChange={(event) => {
              const typed = event.target.value;
              onDateChange(typed);
              if (dateProblemOf(typed) === undefined) setCheckingDate(false);
            }}
            onBlur={() => {
              if (date !== "") setCheckingDate(true);
            }}
            aria-invalid={dateProblem === undefined ? undefined : true}
            aria-describedby={dateProblem === undefined ? undefined : dateErrorId}
          />
          {dateProblem !== undefined && (
            <p id={dateErrorId} className="field-error">
              {dateProblem}
            </p>
          )}
        </div>
      </div>
      <fieldset className="axis-toggle">
        <legend>Columns</legend>
        <label>
          <input
            type="radio"
            name={axisName}
            checked={axis === "bay"}
            onChange={() => {
              setAxis("bay");
            }}
          />
          Bays
        </label>
        <label>
          <input
            type="radio"
            name={axisName}
            checked={axis === "technician"}
            onChange={() => {
              setAxis("technician");
            }}
          />
          Technicians
        </label>
      </fieldset>

      <div role="status" aria-live="polite" className="announcement neutral">
        {announcement}
      </div>

      {!validDate && <p className="hint">Pick a date to see the board.</p>}
      {validDate && board.isPending && <p className="hint">Loading the board…</p>}
      {board.isError && (
        <p className="field-error">Could not load the board. {loadFailure(board.error)}</p>
      )}
      {board.data !== undefined && (
        <BoardTable
          board={board.data}
          axis={axis}
          slotMinutes={dealership.slotMinutes}
          freeStarts={freeStarts}
          serviceNameOf={serviceNameOf}
          onCancelled={(message) => {
            setAnnouncement(message);
            onCancelFinished?.();
          }}
        />
      )}
    </div>
  );
}

interface BoardTableProps {
  board: DayBoardData;
  axis: Axis;
  slotMinutes: number;
  freeStarts: readonly string[];
  serviceNameOf: (serviceTypeId: string) => string;
  onCancelled: (message: string) => void;
}

function BoardTable({
  board,
  axis,
  slotMinutes,
  freeStarts,
  serviceNameOf,
  onCancelled,
}: BoardTableProps) {
  const step = slotMinutes > 0 ? slotMinutes : FALLBACK_SLOT_MINUTES;
  const columns = columnsOf(board, axis);
  const empty = board.appointments.length === 0;
  const rows = empty
    ? freeStartRowsOf(freeStarts, step)
    : appointmentRowsOf(board.appointments, board.date, step);
  const firstRowMinute = rows.at(0) ?? 0;
  const layouts = new Map(
    columns.map((column) => [
      column.id,
      layoutOf(
        board.appointments.filter((appointment) => columnIdOf(appointment, axis) === column.id),
        board.date,
        firstRowMinute,
        step,
      ),
    ]),
  );

  return (
    <div className="board-scroll">
      {empty && <p className="hint">No appointments on this day.</p>}
      <table className="board-table">
        <caption>
          {board.date} · times in {board.timeZone}
        </caption>
        <thead>
          <tr>
            <th scope="col">Time</th>
            {columns.map((column) => (
              <th scope="col" key={column.id}>
                {column.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((minute, rowIndex) => (
            <tr key={minute}>
              <th scope="row">{clockAt(minute)}</th>
              {columns.map((column) => {
                const layout = layouts.get(column.id);
                const block = layout?.startingAt.get(rowIndex);
                if (block !== undefined) {
                  const busy = block.appointments.some((appointment) =>
                    LIVE_STATUSES.has(appointment.status),
                  );
                  return (
                    <td
                      key={column.id}
                      rowSpan={block.rowCount}
                      className={busy ? "busy" : undefined}
                    >
                      {block.appointments.map((appointment) => (
                        <AppointmentCard
                          key={appointment.id}
                          appointment={appointment}
                          axis={axis}
                          serviceName={serviceNameOf(appointment.serviceTypeId)}
                          onCancelled={onCancelled}
                        />
                      ))}
                    </td>
                  );
                }
                if (layout?.covered.has(rowIndex) === true) return null;
                return <td key={column.id} />;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
