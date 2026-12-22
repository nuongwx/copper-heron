import { useQueryClient, type Query } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import {
  dealershipOfQuery,
  dealershipsQuery,
  isAppointment,
  isDealershipList,
  loadFailure,
} from "../api/queries.js";
import { SEEDED_STAFF } from "./seeded-staff.js";
import { staffStore, useSelectedStaffId } from "./staff-store.js";

export interface StaffPickerProps {
  disabled?: boolean;
}

function staffNameOf(staffId: string): string {
  return SEEDED_STAFF.find((staff) => staff.id === staffId)?.name ?? staffId;
}

function failureOf(error: unknown): string {
  return error instanceof Error ? loadFailure(error) : "The dealership list did not load.";
}

export function StaffPicker({ disabled = false }: StaffPickerProps) {
  const selectedId = useSelectedStaffId();
  const queryClient = useQueryClient();
  const inputId = useId();
  const errorId = useId();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const latestSwitch = useRef(0);

  async function switchTo(staffId: string): Promise<void> {
    latestSwitch.current += 1;
    const serial = latestSwitch.current;
    setFailure(null);
    if (staffId === selectedId) {
      setPendingId(null);
      return;
    }
    setPendingId(staffId);
    try {
      const visible = await queryClient.query({ ...dealershipsQuery(staffId), staleTime: 0 });
      while (staffStore.isKept()) await staffStore.released();
      if (serial !== latestSwitch.current) return;
      const visibleIds = new Set(visible.map((dealership) => dealership.id));
      const hiddenFromStaff = (query: Query) => {
        const dealershipId = dealershipOfQuery(query.queryKey);
        return dealershipId !== null && !visibleIds.has(dealershipId);
      };
      const isNewList = (query: Query) =>
        isDealershipList(query.queryKey) && query.queryKey[1] === staffId;
      const isBookingOnShow = (query: Query) =>
        isAppointment(query.queryKey) && query.getObserversCount() > 0;
      staffStore.select(staffId);
      queryClient.removeQueries({ predicate: hiddenFromStaff });
      queryClient.removeQueries({
        type: "inactive",
        predicate: (query) => !isNewList(query) && !isBookingOnShow(query),
      });
      void queryClient.invalidateQueries({
        predicate: (query) => !isDealershipList(query.queryKey),
      });
    } catch (error) {
      if (serial !== latestSwitch.current) return;
      setFailure(`Could not switch to ${staffNameOf(staffId)}. ${failureOf(error)}`);
    } finally {
      if (serial === latestSwitch.current) setPendingId(null);
    }
  }

  return (
    <div className="staff-picker">
      <label htmlFor={inputId}>Acting as</label>
      <select
        id={inputId}
        value={selectedId}
        disabled={disabled}
        title={disabled ? "Locked while a booking is being sent." : undefined}
        aria-describedby={failure === null ? undefined : errorId}
        onChange={(event) => {
          void switchTo(event.target.value);
        }}
      >
        {SEEDED_STAFF.map((staff) => (
          <option key={staff.id} value={staff.id}>
            {staff.name}
          </option>
        ))}
      </select>
      <p role="status" className="hint switch-status">
        {pendingId === null ? "" : `Switching to ${staffNameOf(pendingId)}…`}
      </p>
      <div role="alert" className="switch-failure">
        {failure !== null && (
          <p id={errorId} className="field-error">
            {failure}
          </p>
        )}
      </div>
    </div>
  );
}
