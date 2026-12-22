import type { Problem } from "@app/contract";
import { useSyncExternalStore } from "react";
import type { TimingMetric } from "../api/server-timing.js";

export interface InspectorEntry {
  id: string;
  method: "GET" | "POST";
  path: string;
  status: number;
  requestId: string | null;
  durationMs: number;
  serverTiming: TimingMetric[];
  problem: Problem | null;
  problemBody: string | null;
  startedAt: number;
}

export const INSPECTOR_CAPACITY = 200;

type Listener = () => void;

let entries: readonly InspectorEntry[] = [];
let recorded = 0;
const listeners = new Set<Listener>();

function publish(next: readonly InspectorEntry[]): void {
  entries = next;
  for (const listener of listeners) listener();
}

export const inspectorStore = {
  subscribe: (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: (): readonly InspectorEntry[] => entries,
  record: (entry: Omit<InspectorEntry, "id">): void => {
    recorded += 1;
    publish([...entries, { ...entry, id: String(recorded) }].slice(-INSPECTOR_CAPACITY));
  },
  clear: (): void => {
    publish([]);
  },
};

export function useInspectorEntries(): readonly InspectorEntry[] {
  return useSyncExternalStore(inspectorStore.subscribe, inspectorStore.getSnapshot);
}
