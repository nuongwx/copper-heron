import { vi } from "vitest";
import { metrics } from "../../src/telemetry/metrics.js";

export interface DeadlockRetries {
  count(): number;
  restore(): void;
}

export function countDeadlockRetries(): DeadlockRetries {
  let retries = 0;
  const spy = vi.spyOn(metrics, "deadlockRetries", "get").mockReturnValue({
    add(value) {
      retries += value;
    },
  });
  return {
    count: () => retries,
    restore: () => {
      spy.mockRestore();
    },
  };
}
