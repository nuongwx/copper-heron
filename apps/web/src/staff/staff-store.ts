import { useSyncExternalStore } from "react";
import { SEEDED_STAFF } from "./seeded-staff.js";

type Listener = () => void;

let selectedId: string = SEEDED_STAFF[0].id;
const listeners = new Set<Listener>();

export const staffStore = {
  subscribe: (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: (): string => selectedId,
  select: (staffId: string): void => {
    selectedId = staffId;
    for (const listener of listeners) listener();
  },
};

export function useSelectedStaffId(): string {
  return useSyncExternalStore(staffStore.subscribe, staffStore.getSnapshot);
}
