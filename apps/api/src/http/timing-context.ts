import { AsyncLocalStorage } from "node:async_hooks";

interface Timings {
  dbMs: number;
  lockMs: number;
}

const storage = new AsyncLocalStorage<Timings>();

export function runWithTimings<T>(fn: () => T): T {
  return storage.run({ dbMs: 0, lockMs: 0 }, fn);
}

export function recordDb(ms: number): void {
  const store = storage.getStore();
  if (store) store.dbMs += ms;
}

export function recordLock(ms: number): void {
  const store = storage.getStore();
  if (store) store.lockMs += ms;
}

export function currentTimings(): Timings {
  const store = storage.getStore();
  return { dbMs: store?.dbMs ?? 0, lockMs: store?.lockMs ?? 0 };
}
