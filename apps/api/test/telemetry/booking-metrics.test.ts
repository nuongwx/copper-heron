import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { Writable } from "node:stream";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { startTelemetry, type Telemetry } from "../../src/telemetry/start.js";
import { testClock } from "../../src/time/clock.js";
import type { TestDatabase } from "../support/postgres.js";

const NOW = "2027-01-13T07:00:00Z";
const LIMIT_MS = 60_000;

let telemetry: Telemetry;
let database: TestDatabase | undefined;
let app: FastifyInstance | undefined;
let metricsUrl: string;
let ids: typeof import("../../src/seed/fixtures.js");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    DEV_STAND_IN_AUTH: "true",
  });
  const metricsPort = await freePort();
  metricsUrl = `http://127.0.0.1:${String(metricsPort)}/metrics`;
  telemetry = startTelemetry(config, { spanExporter: new InMemorySpanExporter(), metricsPort });

  const postgres = await import("../support/postgres.js");
  const { buildApp } = await import("../../src/app.js");
  const { seed } = await import("../../src/seed/seed.js");
  const { createStaffDirectory } = await import("../../src/staff/staff-directory.js");
  ids = await import("../../src/seed/fixtures.js");
  database = await postgres.startTestDatabase();
  await seed(database.owner.db, Temporal.Instant.from(NOW));
  app = await buildApp({
    config,
    db: database.app.db,
    clock: testClock(NOW),
    random: () => 0.1,
    staffDirectory: createStaffDirectory(database.app.db),
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
  await app.ready();
}, LIMIT_MS);

afterAll(async () => {
  await app?.close();
  const { stopTestDatabase } = await import("../support/postgres.js");
  await stopTestDatabase(database);
  await telemetry.shutdown();
});

async function bookAlignment(plate: string): Promise<number | undefined> {
  const res = await app?.inject({
    method: "POST",
    url: "/api/appointments",
    headers: { "x-dev-staff-id": ids.RILEY_ID, "idempotency-key": randomUUID() },
    payload: {
      dealershipId: ids.RIVERSIDE_ID,
      serviceTypeId: ids.SEED_IDS.serviceTypes.alignment,
      localStart: "2027-01-13T10:00",
      vehicle: { identifiers: [{ type: "plate", value: plate }] },
      contact: { name: "Metric Case", email: "metric.case@example.test" },
    },
  });
  return res?.statusCode;
}

function samplesOf(text: string, metric: string, label?: string): number[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith(`${metric}{`) || line.startsWith(`${metric} `))
    .filter((line) => label === undefined || line.includes(label))
    .map((line) => Number(line.slice(line.lastIndexOf(" ") + 1)));
}

describe("booking metrics", { timeout: LIMIT_MS }, () => {
  it("count a real booking and a real refusal, and time both in seconds", async () => {
    const started = performance.now();
    expect(await bookAlignment("METRIC1")).toBe(201);
    expect(await bookAlignment("METRIC2")).toBe(409);
    const elapsedSeconds = (performance.now() - started) / 1000;

    const text = await (await fetch(metricsUrl)).text();
    expect(samplesOf(text, "booking_attempts_total", 'outcome="created"')).toEqual([1]);
    expect(samplesOf(text, "booking_attempts_total", 'outcome="refused"')).toEqual([1]);
    expect(samplesOf(text, "booking_attempts_total")).toHaveLength(2);
    expect(samplesOf(text, "booking_refusals_total", 'reason="no_bay"')).toEqual([1]);
    expect(samplesOf(text, "booking_refusals_total")).toHaveLength(1);
    expect(samplesOf(text, "booking_duration_seconds_count")).toEqual([2]);
    const [measuredSeconds] = samplesOf(text, "booking_duration_seconds_sum");
    expect(measuredSeconds).toBeGreaterThan(0);
    expect(measuredSeconds).toBeLessThanOrEqual(elapsedSeconds);
  });
});
