import { useSyncExternalStore } from "react";
import { SEEDED_STAFF } from "./seeded-staff.js";

type Listener = () => void;

let selectedId: string = SEEDED_STAFF[0].id;
const listeners = new Set<Listener>();
let writesInFlight = 0;
let waitingForWrites: Listener[] = [];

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
  keepWhile: async <T>(write: () => Promise<T>): Promise<T> => {
    writesInFlight += 1;
    try {
      return await write();
    } finally {
      writesInFlight -= 1;
      if (writesInFlight === 0) {
        const released = waitingForWrites;
        waitingForWrites = [];
        for (const release of released) release();
      }
    }
  },
  isKept: (): boolean => writesInFlight > 0,
  released: (): Promise<void> =>
    new Promise((resolve) => {
      waitingForWrites.push(resolve);
    }),
};

export function useSelectedStaffId(): string {
  return useSyncExternalStore(staffStore.subscribe, staffStore.getSnapshot);
}
