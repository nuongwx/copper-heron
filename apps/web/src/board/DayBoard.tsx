import {
  Appointment,
  CancelRequest,
  type DayBoard as DayBoardData,
  type Dealership,
} from "@app/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { apiFetch } from "../api/client.js";
import {
  dayBoardQuery,
  isLocalDate,
  loadFailure,
  refreshBookings,
  serviceTypesQuery,
} from "../api/queries.js";
import { clockOf, localRange } from "../time/local-values.js";

type Axis = "bay" | "technician";

interface Column {
  id: string;
  name: string;
}

const CANCELLABLE_STATUS = "confirmed";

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

function startRowsOf(appointments: readonly Appointment[]): string[] {
  return [...new Set(appointments.map((appointment) => appointment.localStart))];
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

function CancelControl({ appointment, label, onDone }: CancelControlProps) {
  const queryClient = useQueryClient();
  const reasonId = useId();
  const errorId = useId();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!asking) {
    return (
      <button
        type="button"
        className="quiet"
        onClick={() => {
          setAsking(true);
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
      setAsking(false);
      onDone(`Cancelled ${label}.`);
    } else {
      setError(cancelFailure(result.status));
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
}

export function DayBoard({
  dealerships,
  dealership,
  date,
  onDealershipChange,
  onDateChange,
}: DayBoardProps) {
  const validDate = isLocalDate(date);
  const board = useQuery({ ...dayBoardQuery(dealership.id, date), enabled: validDate });
  const serviceTypes = useQuery(serviceTypesQuery(dealership.id));
  const [axis, setAxis] = useState<Axis>("bay");
  const [announcement, setAnnouncement] = useState("");
  const axisName = useId();
  const dealershipFieldId = useId();
  const dateFieldId = useId();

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
            type="date"
            value={date}
            onChange={(event) => {
              onDateChange(event.target.value);
            }}
          />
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
          serviceNameOf={serviceNameOf}
          onCancelled={setAnnouncement}
        />
      )}
    </div>
  );
}

interface BoardTableProps {
  board: DayBoardData;
  axis: Axis;
  serviceNameOf: (serviceTypeId: string) => string;
  onCancelled: (message: string) => void;
}

function BoardTable({ board, axis, serviceNameOf, onCancelled }: BoardTableProps) {
  const columns = columnsOf(board, axis);
  const rows = startRowsOf(board.appointments);
  return (
    <div className="board-scroll">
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
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length + 1} className="hint">
                No appointments on this day.
              </td>
            </tr>
          )}
          {rows.map((localStart) => (
            <tr key={localStart}>
              <th scope="row">{clockOf(localStart)}</th>
              {columns.map((column) => (
                <td key={column.id}>
                  {board.appointments
                    .filter(
                      (appointment) =>
                        appointment.localStart === localStart &&
                        columnIdOf(appointment, axis) === column.id,
                    )
                    .map((appointment) => (
                      <AppointmentCard
                        key={appointment.id}
                        appointment={appointment}
                        axis={axis}
                        serviceName={serviceNameOf(appointment.serviceTypeId)}
                        onCancelled={onCancelled}
                      />
                    ))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
