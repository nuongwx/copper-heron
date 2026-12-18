import { useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { SEEDED_STAFF } from "./seeded-staff.js";
import { staffStore, useSelectedStaffId } from "./staff-store.js";

export function StaffPicker() {
  const selectedId = useSelectedStaffId();
  const queryClient = useQueryClient();
  const inputId = useId();

  return (
    <div className="staff-picker">
      <label htmlFor={inputId}>Acting as</label>
      <select
        id={inputId}
        value={selectedId}
        onChange={(event) => {
          staffStore.select(event.target.value);
          void queryClient.resetQueries();
        }}
      >
        {SEEDED_STAFF.map((staff) => (
          <option key={staff.id} value={staff.id}>
            {staff.name}
          </option>
        ))}
      </select>
    </div>
  );
}
