import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shutdownWithin, type ShutdownOutcome } from "../../src/telemetry/start.js";

const CAP_MS = 2000;

function track(outcome: Promise<ShutdownOutcome>): { current: ShutdownOutcome | "pending" } {
  const state: { current: ShutdownOutcome | "pending" } = { current: "pending" };
  void outcome.then((value) => {
    state.current = value;
  });
  return state;
}

describe("telemetry shutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("telemetry shutdown is capped", async () => {
    const hanging = { shutdown: () => new Promise<void>(() => undefined) };
    const outcome = track(shutdownWithin(hanging, CAP_MS));
    await vi.advanceTimersByTimeAsync(CAP_MS - 1);
    expect(outcome.current).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.current).toBe("timed_out");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("telemetry shutdown failure is reported, not thrown", async () => {
    const failing = { shutdown: () => Promise.reject(new Error("connect ECONNREFUSED")) };
    const outcome = track(shutdownWithin(failing, CAP_MS));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.current).toBe("failed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("telemetry shutdown that finishes is stopped", async () => {
    const clean = { shutdown: () => Promise.resolve() };
    const outcome = track(shutdownWithin(clean, CAP_MS));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.current).toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);
  });
});
