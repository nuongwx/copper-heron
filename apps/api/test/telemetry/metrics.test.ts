import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
import { metrics, registerPoolGauges } from "../../src/telemetry/metrics.js";
import { withSpan } from "../../src/telemetry/spans.js";
import { startTelemetry, type Telemetry } from "../../src/telemetry/start.js";
import { testClock } from "../../src/time/clock.js";

const STAFF_ID = "3f1c2b6e-8a4d-4e0b-9c57-1d2e3f4a5b6c";
const staff: StaffMember = {
  id: STAFF_ID,
  dealerGroupId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  displayName: "Riley Example",
  dealershipIds: [],
};
const auth = { "x-dev-staff-id": STAFF_ID };
const traceIdShape = /^[0-9a-f]{32}$/;
const clientAddressKeys = [
  "client.address",
  "client.port",
  "network.peer.address",
  "network.peer.port",
  "net.peer.ip",
  "net.peer.port",
  "http.client_ip",
];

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

const EVENTUALLY_LIMIT_MS = 30_000;
const EVENTUALLY_POLL_MS = 20;
const TEST_LIMIT_MS = EVENTUALLY_LIMIT_MS * 2;

async function eventually<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + EVENTUALLY_LIMIT_MS;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, EVENTUALLY_POLL_MS));
  }
  throw new Error("condition not met");
}

const exporter = new InMemorySpanExporter();
let telemetry: Telemetry;
let app: FastifyInstance;
let baseUrl: string;
let metricsUrl: string;
let metricsPort: number;
const errorMarker = "explode-marker-7f3a";

async function scrape(): Promise<string> {
  const res = await fetch(metricsUrl);
  return res.text();
}

function serverSpanFor(traceId: string): Promise<ReadableSpan> {
  return eventually(() =>
    exporter
      .getFinishedSpans()
      .find((s) => s.kind === SpanKind.SERVER && s.spanContext().traceId === traceId),
  );
}

beforeAll(async () => {
  metricsPort = await freePort();
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    DEV_STAND_IN_AUTH: "true",
  });
  telemetry = startTelemetry(config, { spanExporter: exporter, metricsPort });
  metricsUrl = `http://127.0.0.1:${String(metricsPort)}/metrics`;

  const { buildApp } = await import("../../src/app.js");
  app = await buildApp({
    config,
    db: null,
    clock: testClock("2026-12-18T10:00:00Z"),
    random: () => 0.1,
    staffDirectory: { find: (id) => Promise.resolve(id === STAFF_ID ? staff : null) },
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
  app.get("/api/_test/items/:id", (request) => ({ id: (request.params as { id: string }).id }));
  app.get("/api/_test/explode", () => {
    throw new Error(`failure ${errorMarker}`);
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await app.close();
  await telemetry.shutdown();
});

describe("telemetry", { timeout: TEST_LIMIT_MS }, () => {
  it("metrics endpoint is not on the public port", async () => {
    const res = await app.inject({ method: "GET", url: "/metrics" });
    expect(res.statusCode).toBe(404);
  });

  it("http histogram uses the route template", async () => {
    const id = randomUUID();
    const res = await fetch(`${baseUrl}/api/_test/items/${id}`, { headers: auth });
    expect(res.status).toBe(200);
    await res.text();
    const text = await eventually(async () => {
      const body = await scrape();
      return body.includes('http_route="/api/_test/items/:id"') ? body : undefined;
    });
    expect(text).toContain('http_route="/api/_test/items/:id"');
    expect(text).not.toContain(id);
  });

  it("request id is the trace id", async () => {
    const res = await fetch(`${baseUrl}/health`);
    await res.text();
    const requestId = res.headers.get("x-request-id") ?? "";
    expect(requestId).toMatch(traceIdShape);
    const span = await serverSpanFor(requestId);
    expect(span.spanContext().traceId).toBe(requestId);
  });

  it("no client address in spans", async () => {
    const res = await fetch(`${baseUrl}/health`);
    await res.text();
    const traceId = res.headers.get("x-request-id") ?? "";
    const server = await serverSpanFor(traceId);
    const trace = exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);
    expect(trace).toContain(server);
    for (const span of trace) {
      for (const key of clientAddressKeys) {
        expect(span.attributes).not.toHaveProperty([key]);
      }
    }
  });

  it("caller trace context ignored", async () => {
    const callerTraceId = randomBytes(16).toString("hex");
    const callerSpanId = randomBytes(8).toString("hex");
    const res = await fetch(`${baseUrl}/health`, {
      headers: { traceparent: `00-${callerTraceId}-${callerSpanId}-01` },
    });
    await res.text();
    const requestId = res.headers.get("x-request-id") ?? "";
    expect(requestId).toMatch(traceIdShape);
    expect(requestId).not.toBe(callerTraceId);
  });

  it("booking counters exported", async () => {
    metrics.bookingAttempts.add(1, { outcome: "created" });
    const text = await scrape();
    const line = text
      .split("\n")
      .find((l) => l.startsWith("booking_attempts_total") && l.includes('outcome="created"'));
    expect(line).toBeDefined();
  });

  it("custom histograms use second buckets and fixed names", async () => {
    metrics.lockWaitSeconds.record(0.004, { lock: "dealership" });
    metrics.bookingDurationSeconds.record(0.3);
    metrics.bookingRefusals.add(1, { reason: "vehicle_ambiguous" });
    metrics.deadlockRetries.add(1);
    const text = await scrape();
    expect(text).toMatch(
      /^booking_lock_wait_seconds_bucket\{lock="dealership",.*le="0\.005"\} 1$/m,
    );
    expect(text).toMatch(/^booking_duration_seconds_bucket\{.*le="0\.5"\} 1$/m);
    expect(text).toMatch(/^booking_duration_seconds_bucket\{.*le="5"\} 1$/m);
    expect(text).toMatch(/^booking_refusals_total\{reason="vehicle_ambiguous",.*\} 1$/m);
    expect(text).toMatch(/^booking_deadlock_retries_total(\{.*\})? 1$/m);
  });

  it("pool gauges report pool counts", async () => {
    const pool = { totalCount: 7, idleCount: 3, waitingCount: 2 } as unknown as pg.Pool;
    registerPoolGauges(pool);
    const text = await scrape();
    expect(text).toMatch(/^db_pool_connections\{state="total",.*\} 7$/m);
    expect(text).toMatch(/^db_pool_connections\{state="idle",.*\} 3$/m);
    expect(text).toMatch(/^db_pool_connections\{state="waiting",.*\} 2$/m);
  });

  it("withSpan records a named span with attributes and error status", async () => {
    const value = await withSpan("booking.lock", { lock: "vehicle" }, () => Promise.resolve(42));
    expect(value).toBe(42);
    const failure = new Error("boom");
    await expect(
      withSpan("booking.candidate", { outcome: "lost" }, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    const spans = exporter.getFinishedSpans();
    const lock = spans.find((s) => s.name === "booking.lock");
    const candidate = spans.find((s) => s.name === "booking.candidate");
    expect(lock?.attributes).toMatchObject({ lock: "vehicle" });
    expect(lock?.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(candidate?.attributes).toMatchObject({ outcome: "lost" });
    expect(candidate?.status.code).toBe(SpanStatusCode.ERROR);
  });

  it("thrown error messages stay out of span attributes and events", async () => {
    const res = await fetch(`${baseUrl}/api/_test/explode`, { headers: auth });
    expect(res.status).toBe(500);
    await res.text();
    const traceId = res.headers.get("x-request-id") ?? "";
    await serverSpanFor(traceId);
    const trace = exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);
    expect(trace.length).toBeGreaterThan(1);
    for (const span of trace) {
      expect(JSON.stringify(span.attributes)).not.toContain(errorMarker);
      for (const event of span.events) {
        expect(event.name).not.toContain(errorMarker);
        expect(JSON.stringify(event.attributes ?? {})).not.toContain(errorMarker);
      }
    }
  });

  it("thrown error messages stay out of span status messages and the error code stays", async () => {
    const res = await fetch(`${baseUrl}/api/_test/explode`, { headers: auth });
    expect(res.status).toBe(500);
    await res.text();
    const traceId = res.headers.get("x-request-id") ?? "";
    const server = await serverSpanFor(traceId);
    const trace = exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);
    const failed = trace.filter((span) => span.status.code === SpanStatusCode.ERROR);
    expect(failed.length).toBeGreaterThan(1);
    expect(failed).toContain(server);
    for (const span of trace) {
      expect(span.status.message ?? "").not.toContain(errorMarker);
      expect(span.status).not.toHaveProperty("message");
    }
  });

  it("metrics scrapes are not traced", async () => {
    const before = exporter.getFinishedSpans().length;
    await scrape();
    await scrape();
    const sentinel = await fetch(`${baseUrl}/health`);
    await sentinel.text();
    const sentinelSpan = await serverSpanFor(sentinel.headers.get("x-request-id") ?? "");
    const spansSinceScrape = exporter.getFinishedSpans().slice(before);
    expect(spansSinceScrape).toContain(sentinelSpan);
    const scrapeSpans = spansSinceScrape
      .filter(
        (s) =>
          s.kind === SpanKind.SERVER &&
          Object.values(s.attributes).some(
            (value) => value === metricsPort || value === "/metrics",
          ),
      )
      .map((s) => ({ name: s.name, attributes: s.attributes }));
    expect(scrapeSpans).toEqual([]);
  });
});
