import {
  Appointment,
  CancelRequest,
  type Availability,
  type DayBoard as DayBoardData,
  type Dealership,
  type ServiceType,
} from "@app/contract";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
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
import { staffStore } from "../staff/staff-store.js";
import { DATE_PLACEHOLDER, dateProblemOf } from "../time/local-input.js";
import { clockAt, clockOf, datePartOf, localRange, minutesOf } from "../time/local-values.js";

type Axis = "bay" | "technician";

interface Column {
  id: string;
  name: string;
}

const CANCELLABLE_STATUS = "confirmed";
const MINUTES_PER_DAY = 24 * 60;
const FALLBACK_SLOT_MINUTES = 15;

interface Span {
  start: number;
  end: number;
}

interface Placed {
  appointment: Appointment;
  minutes: number;
  firstRow: number;
  endRow: number;
}

interface CardCell {
  id: string;
  firstRow: number;
  endRow: number;
  cards: Placed[];
}

interface BoardAnnouncement {
  viewKey: string;
  message: string;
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

function isCancelled(appointment: Appointment): boolean {
  return appointment.status === "cancelled";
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

function spanningAll(spans: readonly Span[]): Span | null {
  if (spans.length === 0) return null;
  return {
    start: Math.min(...spans.map((span) => span.start)),
    end: Math.max(...spans.map((span) => span.end)),
  };
}

function freeSpanOf(
  serviceTypes: readonly ServiceType[],
  availabilities: readonly (Availability | undefined)[],
): Span | null {
  return spanningAll(
    serviceTypes.flatMap((serviceType, index) =>
      (availabilities[index]?.starts ?? []).map((start) => {
        const startMinute = minutesOf(start.localTime);
        return {
          start: startMinute,
          end: Math.min(MINUTES_PER_DAY, startMinute + serviceType.durationMinutes),
        };
      }),
    ),
  );
}

function boardRowsOf(
  appointments: readonly Appointment[],
  date: string,
  freeSpan: Span | null,
  slotMinutes: number,
): number[] {
  const spans = appointments.map((appointment) => spanOf(appointment, date));
  const drawn = spanningAll(freeSpan === null ? spans : [...spans, freeSpan]);
  return drawn === null ? [] : gridRowsOf(drawn, slotMinutes);
}

function cardCellsOf(
  appointments: readonly Appointment[],
  date: string,
  firstRowMinute: number,
  slotMinutes: number,
): CardCell[] {
  const placed = appointments
    .map((appointment) => {
      const span = spanOf(appointment, date);
      const firstRow = Math.floor((span.start - firstRowMinute) / slotMinutes);
      const endRow = Math.max(firstRow + 1, Math.ceil((span.end - firstRowMinute) / slotMinutes));
      return { appointment, minutes: span.end - span.start, firstRow, endRow };
    })
    .sort(
      (a, b) =>
        a.appointment.localStart.localeCompare(b.appointment.localStart) || a.endRow - b.endRow,
    );
  const cells: CardCell[] = [];
  for (const entry of placed) {
    const previous = cells.at(-1);
    if (previous !== undefined && entry.firstRow < previous.endRow) {
      previous.cards.push(entry);
      previous.endRow = Math.max(previous.endRow, entry.endRow);
    } else {
      cells.push({
        id: entry.appointment.id,
        firstRow: entry.firstRow,
        endRow: entry.endRow,
        cards: [entry],
      });
    }
  }
  return cells;
}

function cancelFailure(status: number): string {
  if (status === 0) return "No answer from the server. The board has been refreshed: check it.";
  if (status === 409) return "This appointment has already changed. The board has been refreshed.";
  if (status === 404) return "This appointment was not found.";
  if (status === 503) return "Busy, try again.";
  return `The server could not cancel it (${String(status)}).`;
}

interface CancelDraft {
  reason: string;
  sending: boolean;
  error: string | null;
}

interface CancelForms {
  draftOf: (appointmentId: string) => CancelDraft | undefined;
  change: (appointmentId: string, draft: CancelDraft) => void;
  close: (appointmentId: string) => void;
  focusedId: RefObject<string | null>;
}

interface CancelDrafts {
  viewKey: string;
  byId: ReadonlyMap<string, CancelDraft>;
}

const EMPTY_DRAFT: CancelDraft = { reason: "", sending: false, error: null };

function useCancelForms(viewKey: string): CancelForms {
  const [drafts, setDrafts] = useState<CancelDrafts>({ viewKey, byId: new Map() });
  if (drafts.viewKey !== viewKey) setDrafts({ viewKey, byId: new Map() });
  const focusedId = useRef<string | null>(null);

  function edit(apply: (byId: Map<string, CancelDraft>) => void): void {
    setDrafts((current) => {
      if (current.viewKey !== viewKey) return current;
      const byId = new Map(current.byId);
      apply(byId);
      return { viewKey, byId };
    });
  }

  return {
    draftOf: (appointmentId) => drafts.byId.get(appointmentId),
    change: (appointmentId, draft) => {
      edit((byId) => byId.set(appointmentId, draft));
    },
    close: (appointmentId) => {
      edit((byId) => byId.delete(appointmentId));
    },
    focusedId,
  };
}

interface CancelControlProps {
  appointment: Appointment;
  label: string;
  forms: CancelForms;
  onDone: (message: string) => void;
}

function CancelControl({ appointment, label, forms, onDone }: CancelControlProps) {
  const queryClient = useQueryClient();
  const reasonId = useId();
  const errorId = useId();
  const reasonRef = useRef<HTMLInputElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const { focusedId } = forms;
  const draft = forms.draftOf(appointment.id);

  useEffect(() => {
    if (focusedId.current !== appointment.id) return;
    (reasonRef.current ?? cancelButtonRef.current)?.focus();
  }, [appointment.id, draft, focusedId]);

  const rememberFocus = {
    onFocus: () => {
      focusedId.current = appointment.id;
    },
    onBlur: () => {
      focusedId.current = null;
    },
  };

  function changeAndFocus(next: CancelDraft): void {
    focusedId.current = appointment.id;
    forms.change(appointment.id, next);
  }

  if (draft === undefined) {
    return (
      <button
        ref={cancelButtonRef}
        type="button"
        className="quiet"
        {...rememberFocus}
        onClick={() => {
          changeAndFocus(EMPTY_DRAFT);
        }}
      >
        Cancel
      </button>
    );
  }

  const { reason, sending, error } = draft;

  async function confirm(): Promise<void> {
    const parsed = CancelRequest.safeParse({ reason });
    if (!parsed.success) {
      changeAndFocus({ reason, sending: false, error: "Enter a reason." });
      return;
    }
    forms.change(appointment.id, { reason, sending: true, error: null });
    const result = await apiFetch({
      method: "POST",
      path: `/api/appointments/${encodeURIComponent(appointment.id)}/cancel`,
      schema: Appointment,
      body: parsed.data,
    });
    if (result.ok) {
      queryClient.setQueryData(appointmentQuery(result.data.id).queryKey, result.data);
      focusedId.current = null;
      forms.close(appointment.id);
      onDone(`Cancelled ${label}.`);
    } else {
      changeAndFocus({ reason, sending: false, error: cancelFailure(result.status) });
    }
    refreshBookings(queryClient);
  }

  return (
    <form
      className="cancel-form"
      aria-label={`Cancel ${label}`}
      noValidate
      {...rememberFocus}
      onSubmit={(event) => {
        event.preventDefault();
        void staffStore.keepWhile(confirm);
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
          forms.change(appointment.id, { ...draft, reason: event.target.value });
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
            focusedId.current = appointment.id;
            forms.close(appointment.id);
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
  minutes: number;
  serviceName: string;
  forms: CancelForms;
  onCancelled: (message: string) => void;
}

function AppointmentCard({
  appointment,
  axis,
  minutes,
  serviceName,
  forms,
  onCancelled,
}: AppointmentCardProps) {
  const range = localRange(appointment.localStart, appointment.localEnd);
  return (
    <article
      className={`appointment status-${appointment.status}`}
      style={{ flexGrow: Math.max(minutes, 1) }}
      aria-label={`${range} ${serviceName}`}
    >
      <p className="appointment-time">{range}</p>
      <p className="appointment-service">{serviceName}</p>
      <p className="appointment-meta">{otherResourceOf(appointment, axis)}</p>
      <p
        className={
          appointment.status === "confirmed"
            ? "appointment-status visually-hidden"
            : "appointment-status"
        }
      >
        {appointment.status}
      </p>
      {appointment.status === CANCELLABLE_STATUS && (
        <CancelControl
          appointment={appointment}
          label={`${range} ${serviceName}`}
          forms={forms}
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
  const offered = serviceTypes.data ?? [];
  const availabilities = useQueries({
    queries: offered.map((serviceType) => ({
      ...availabilityQuery(dealership.id, serviceType.id, date),
      enabled: validDate,
    })),
    combine: (results) => results.map((result) => result.data),
  });
  const freeSpan = freeSpanOf(offered, availabilities);
  const [axis, setAxis] = useState<Axis>("bay");
  const viewKey = `${dealership.id} ${date}`;
  const [announcement, setAnnouncement] = useState<BoardAnnouncement | null>(null);
  const cancelForms = useCancelForms(viewKey);
  const [cancelledOpen, setCancelledOpen] = useState(false);
  if (announcement !== null && announcement.viewKey !== viewKey) setAnnouncement(null);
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
        {announcement?.message}
      </div>

      {!validDate && <p className="hint">Pick a date to see the board.</p>}
      {validDate && board.isPending && <p className="hint">Loading the board…</p>}
      {board.isError && (
        <p className="field-error">Could not load the board. {loadFailure(board.error)}</p>
      )}
      {board.data !== undefined && (
        <>
          <CancelledList
            appointments={board.data.appointments}
            serviceNameOf={serviceNameOf}
            open={cancelledOpen}
            onToggle={setCancelledOpen}
          />
          <BoardTable
            board={board.data}
            axis={axis}
            slotMinutes={dealership.slotMinutes}
            freeSpan={freeSpan}
            serviceNameOf={serviceNameOf}
            cancelForms={cancelForms}
            onCancelled={(message) => {
              setAnnouncement({ viewKey, message });
              onCancelFinished?.();
            }}
          />
        </>
      )}
    </div>
  );
}

interface BoardTableProps {
  board: DayBoardData;
  axis: Axis;
  slotMinutes: number;
  freeSpan: Span | null;
  serviceNameOf: (serviceTypeId: string) => string;
  cancelForms: CancelForms;
  onCancelled: (message: string) => void;
}

function BoardTable({
  board,
  axis,
  slotMinutes,
  freeSpan,
  serviceNameOf,
  cancelForms,
  onCancelled,
}: BoardTableProps) {
  const step = slotMinutes > 0 ? slotMinutes : FALLBACK_SLOT_MINUTES;
  const columns = columnsOf(board, axis);
  const empty = board.appointments.length === 0;
  const live = board.appointments.filter((appointment) => !isCancelled(appointment));
  const rows = boardRowsOf(live, board.date, freeSpan, step);
  const firstRowMinute = rows.at(0) ?? 0;
  const cellsByColumn = new Map(
    columns.map((column) => [
      column.id,
      cardCellsOf(
        live.filter((appointment) => columnIdOf(appointment, axis) === column.id),
        board.date,
        firstRowMinute,
        step,
      ),
    ]),
  );

  return (
    <div className="board-scroll">
      {empty && <p className="hint">No appointments on this day.</p>}
      <table
        className="board-table"
        style={{
          width: `calc(var(--time-column) + ${String(columns.length)} * var(--resource-column))`,
        }}
      >
        <caption>
          {board.date} · times in {board.timeZone}
        </caption>
        <colgroup>
          <col className="time-column" />
          {columns.map((column) => (
            <col key={column.id} className="resource-column" />
          ))}
        </colgroup>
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
          {rows.map((minute, row) => (
            <tr key={minute}>
              <th scope="row">{clockAt(minute)}</th>
              {columns.map((column) => {
                const cell = cellsByColumn
                  .get(column.id)
                  ?.find((candidate) => candidate.firstRow <= row && row < candidate.endRow);
                if (cell === undefined) return <td key={column.id} />;
                if (cell.firstRow < row) return null;
                const rowSpan = cell.endRow - cell.firstRow;
                return (
                  <td key={cell.id} rowSpan={rowSpan} className="card-cell">
                    <div
                      className="card-stack"
                      style={{
                        minHeight: `max(100%, ${String(rowSpan)} * var(--slot-row) - var(--cell-frame))`,
                      }}
                    >
                      {cell.cards.map(({ appointment, minutes }) => (
                        <AppointmentCard
                          key={appointment.id}
                          appointment={appointment}
                          axis={axis}
                          minutes={minutes}
                          serviceName={serviceNameOf(appointment.serviceTypeId)}
                          forms={cancelForms}
                          onCancelled={onCancelled}
                        />
                      ))}
                    </div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface CancelledListProps {
  appointments: readonly Appointment[];
  serviceNameOf: (serviceTypeId: string) => string;
  open: boolean;
  onToggle: (open: boolean) => void;
}

function CancelledList({ appointments, serviceNameOf, open, onToggle }: CancelledListProps) {
  const summaryId = useId();
  const cancelled = appointments.filter(isCancelled);
  if (cancelled.length === 0) return null;
  return (
    <details
      className="cancelled"
      open={open}
      onToggle={(event) => {
        onToggle(event.currentTarget.open);
      }}
    >
      <summary id={summaryId}>{`Cancelled (${String(cancelled.length)})`}</summary>
      <ul className="cancelled-list" aria-labelledby={summaryId}>
        {cancelled.map((appointment) => (
          <li key={appointment.id} className="appointment status-cancelled">
            <p className="appointment-time">
              {localRange(appointment.localStart, appointment.localEnd)}
            </p>
            <p>{serviceNameOf(appointment.serviceTypeId)}</p>
            <p className="appointment-meta">
              {appointment.bay.name} · {appointment.technician.displayName}
            </p>
            <p className="appointment-status">{appointment.status}</p>
          </li>
        ))}
      </ul>
    </details>
  );
}
