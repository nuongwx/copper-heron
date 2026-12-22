import { vi } from "vitest";

export interface FrozenMonotonicClock {
  set(ms: number): void;
  restore(): void;
}

export function freezeMonotonicClock(): FrozenMonotonicClock {
  let now = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    set(ms) {
      now = ms;
    },
    restore() {
      spy.mockRestore();
    },
  };
}
