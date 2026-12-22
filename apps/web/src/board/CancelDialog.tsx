import { Appointment, CancelRequest } from "@app/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { apiFetch } from "../api/client.js";
import { appointmentQuery, refreshBookings } from "../api/queries.js";
import { staffStore } from "../staff/staff-store.js";
import { datePartOf, localRange } from "../time/local-values.js";

const NO_ANSWER = "No answer from the server. The board has been refreshed: check it.";

function cancelFailure(status: number): string {
  if (status === 0) return NO_ANSWER;
  if (status === 409) return "This appointment has already changed. The board has been refreshed.";
  if (status === 404) return "This appointment was not found.";
  if (status === 503) return "Busy, try again.";
  return `The server could not cancel it (${String(status)}).`;
}

export interface CancelDialogProps {
  appointment: Appointment;
  serviceName: string;
  changed: boolean;
  onKeep: () => void;
  onCancelled: (message: string) => void;
}

export function CancelDialog({
  appointment,
  serviceName,
  changed,
  onKeep,
  onCancelled,
}: CancelDialogProps) {
  const queryClient = useQueryClient();
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const range = localRange(appointment.localStart, appointment.localEnd);
  const refused = changed && !sending;
  const error = refused && failure !== NO_ANSWER ? cancelFailure(409) : failure;

  useEffect(() => {
    dialogRef.current?.showModal();
    const open = Promise.withResolvers<undefined>();
    void staffStore.keepWhile(() => open.promise);
    return () => {
      open.resolve(undefined);
    };
  }, []);

  useEffect(() => {
    reasonRef.current?.focus();
  }, [refused]);

  async function confirm(): Promise<void> {
    reasonRef.current?.focus();
    const parsed = CancelRequest.safeParse({ reason });
    if (!parsed.success) {
      setFailure("Enter a reason.");
      return;
    }
    setSending(true);
    setFailure(null);
    const result = await apiFetch({
      method: "POST",
      path: `/api/appointments/${encodeURIComponent(appointment.id)}/cancel`,
      schema: Appointment,
      body: parsed.data,
    });
    setSending(false);
    if (result.ok) {
      queryClient.setQueryData(appointmentQuery(result.data.id).queryKey, result.data);
      onCancelled(`Cancelled ${range} ${serviceName}.`);
    } else {
      setFailure(cancelFailure(result.status));
    }
    refreshBookings(queryClient);
  }

  return (
    <dialog
      ref={dialogRef}
      className="cancel-dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-booking`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && event.repeat) event.preventDefault();
      }}
      onCancel={(event) => {
        if (sending) event.preventDefault();
      }}
      onClose={() => {
        if (sending) dialogRef.current?.showModal();
        else onKeep();
      }}
    >
      <div className="booking-facts">
        <h3 id={`${id}-title`}>Cancel booking</h3>
        <dl id={`${id}-booking`}>
          <dt>Date</dt>
          <dd>{datePartOf(appointment.localStart)}</dd>
          <dt>Time</dt>
          <dd>{range}</dd>
          <dt>Service type</dt>
          <dd>{serviceName}</dd>
          <dt>Bay</dt>
          <dd>{appointment.bay.name}</dd>
          <dt>Technician</dt>
          <dd>{appointment.technician.displayName}</dd>
        </dl>
      </div>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void staffStore.keepWhile(confirm);
        }}
      >
        <div className="field">
          <label htmlFor={`${id}-reason`}>Reason for cancelling</label>
          <input
            ref={reasonRef}
            id={`${id}-reason`}
            value={reason}
            maxLength={CancelRequest.shape.reason.maxLength ?? undefined}
            readOnly={sending}
            autoComplete="off"
            aria-invalid={error === null ? undefined : true}
            aria-describedby={error === null ? undefined : `${id}-error`}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
          <div role="alert">
            {error !== null && (
              <p id={`${id}-error`} className="field-error">
                {error}
              </p>
            )}
          </div>
        </div>
        <div className="cancel-actions">
          <button type="submit" className="danger" disabled={sending || refused}>
            Confirm cancel
          </button>
          <button type="button" disabled={sending} onClick={onKeep}>
            Keep booking
          </button>
        </div>
      </form>
    </dialog>
  );
}
