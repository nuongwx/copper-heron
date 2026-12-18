import { describe, expect, it } from "vitest";
import { shutdownWithin } from "../../src/telemetry/start.js";

describe("telemetry shutdown", () => {
  it("telemetry shutdown is capped", async () => {
    const hanging = { shutdown: () => new Promise<void>(() => undefined) };
    const started = performance.now();
    const outcome = await shutdownWithin(hanging, 50);
    expect(outcome).toBe("timed_out");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("telemetry shutdown failure is reported, not thrown", async () => {
    const failing = { shutdown: () => Promise.reject(new Error("connect ECONNREFUSED")) };
    await expect(shutdownWithin(failing, 1000)).resolves.toBe("failed");
  });

  it("telemetry shutdown that finishes is stopped", async () => {
    const clean = { shutdown: () => Promise.resolve() };
    await expect(shutdownWithin(clean, 1000)).resolves.toBe("stopped");
  });
});
