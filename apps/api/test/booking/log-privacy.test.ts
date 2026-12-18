import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { SpanKind } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { RILEY_ID, RIVERSIDE_ID, SEED_IDS } from "../../src/seed/fixtures.js";
import { resetDatabase } from "../../src/seed/reset.js";
import { seed } from "../../src/seed/seed.js";
import { createStaffDirectory } from "../../src/staff/staff-directory.js";
import { startTelemetry, type Telemetry } from "../../src/telemetry/start.js";
import { testClock } from "../../src/time/clock.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const NOW = "2027-01-13T07:00:00Z";
const ids = SEED_IDS;

const contact = { name: "Morgan Vale", email: "Morgan.Vale@Example.test", phone: "0161 496 0123" };
const vin = "WVWZZZ1KZ77777777";
const plate = "MV51 ABC";
const personalValues = [
  contact.name,
  "Morgan",
  "Vale",
  contact.email,
  "morgan.vale@example.test",
  contact.phone,
  "4960123",
  "+441614960123",
  vin,
  plate,
  "MV51ABC",
];

function body(serviceTypeId: string, localStart: string) {
  return {
    dealershipId: RIVERSIDE_ID,
    serviceTypeId,
    localStart,
    vehicle: {
      identifiers: [
        { type: "vin", value: vin },
        { type: "plate", value: plate, country: "GB" },
      ],
    },
    contact,
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

const exporter = new InMemorySpanExporter();
const lines: string[] = [];
let telemetry: Telemetry;
let t: TestDatabase;
let app: FastifyInstance;
let baseUrl: string;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    DEV_STAND_IN_AUTH: "true",
    LOG_LEVEL: "debug",
  });
  telemetry = startTelemetry(config, { spanExporter: exporter, metricsPort: await freePort() });
  t = await startTestDatabase();
  const { buildApp } = await import("../../src/app.js");
  app = await buildApp({
    config,
    db: t.app.db,
    clock: testClock(NOW),
    random: () => 0.1,
    staffDirectory: createStaffDirectory(t.app.db),
    logStream: new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(...chunk.toString().split("\n").filter(Boolean));
        cb();
      },
    }),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await app.close();
  await stopTestDatabase(t);
  await telemetry.shutdown();
});

beforeEach(async () => {
  await resetDatabase(t.owner.db);
  await seed(t.owner.db, Temporal.Instant.from(NOW));
  lines.length = 0;
  exporter.reset();
});

async function bookAndRefuse(): Promise<string[]> {
  const requestIds: string[] = [];
  for (const expected of [201, 409]) {
    const res = await fetch(`${baseUrl}/api/appointments`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dev-staff-id": RILEY_ID,
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify(body(ids.serviceTypes.alignment, "2027-01-13T10:00")),
    });
    await res.text();
    expect(res.status).toBe(expected);
    requestIds.push(res.headers.get("x-request-id") ?? "");
  }
  return requestIds;
}

async function spansOf(traceIds: string[]): Promise<ReadableSpan[]> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const spans = exporter
      .getFinishedSpans()
      .filter((span) => traceIds.includes(span.spanContext().traceId));
    const servedAll = traceIds.every((id) =>
      spans.some((span) => span.kind === SpanKind.SERVER && span.spanContext().traceId === id),
    );
    if (servedAll) return spans;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("booking spans never finished");
}

describe("booking privacy", () => {
  it("booking logs carry no personal data", async () => {
    const requestIds = await bookAndRefuse();
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const forBookings = parsed.filter((line) => requestIds.includes(String(line.reqId)));
    expect(forBookings.length).toBeGreaterThanOrEqual(4);
    expect(parsed.every((line) => typeof line.reqId === "string")).toBe(true);
    const requestLines = forBookings.filter((line) => line.msg !== "incoming request");
    expect(requestLines.length).toBeGreaterThanOrEqual(2);
    for (const line of requestLines) {
      expect(line.staffId).toBe(RILEY_ID);
    }
    const text = lines.join("\n");
    for (const value of personalValues) {
      expect(text).not.toContain(value);
    }
    expect(text).not.toMatch(/remoteAddress|remotePort/);
  });

  it("booking spans carry no personal data", async () => {
    const traceIds = await bookAndRefuse();
    const spans = await spansOf(traceIds);
    const names = spans.map((span) => span.name);
    expect(names).toContain("booking.transaction");
    expect(names).toContain("booking.candidate");
    expect(names.filter((name) => name === "booking.lock").length).toBeGreaterThanOrEqual(4);
    const locks = spans
      .filter((span) => span.name === "booking.lock")
      .map((span) => span.attributes.lock);
    expect(new Set(locks)).toEqual(new Set(["idempotency", "identity", "dealership", "vehicle"]));
    for (const span of spans) {
      const seen = [
        span.name,
        JSON.stringify(span.attributes),
        span.status.message ?? "",
        ...span.events.flatMap((event) => [event.name, JSON.stringify(event.attributes ?? {})]),
      ].join("\n");
      for (const value of personalValues) {
        expect(seen).not.toContain(value);
      }
    }
  });
});
