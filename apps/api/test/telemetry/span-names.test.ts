import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { Writable } from "node:stream";
import { SpanKind } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig, type Config } from "../../src/config.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
import { startTelemetry, type Telemetry } from "../../src/telemetry/start.js";
import { testClock } from "../../src/time/clock.js";
import type { TestDatabase } from "../support/postgres.js";

const STAFF_ID = "3f1c2b6e-8a4d-4e0b-9c57-1d2e3f4a5b6c";
const staff: StaffMember = {
  id: STAFF_ID,
  dealerGroupId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  displayName: "Riley Example",
  dealershipIds: [],
};
const auth = { "x-dev-staff-id": STAFF_ID };
const sourceText = /=>|function\s*\(|\{|\n/;
const readableName = /^[\w$@./-]+(?: (?:-|->) [\w$@./-]+)*$/;
const fastifyTypes = new Set(["hook", "route-hook", "request-handler"]);

const EVENTUALLY_LIMIT_MS = 30_000;
const EVENTUALLY_POLL_MS = 20;
const TEST_LIMIT_MS = EVENTUALLY_LIMIT_MS * 2;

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

async function eventually<T>(read: () => T | undefined): Promise<T> {
  const deadline = performance.now() + EVENTUALLY_LIMIT_MS;
  while (performance.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, EVENTUALLY_POLL_MS));
  }
  throw new Error("condition not met");
}

const exporter = new InMemorySpanExporter();
let telemetry: Telemetry;
let config: Config;
let app: FastifyInstance;
let baseUrl: string;

interface Trace {
  spans: ReadableSpan[];
  body: unknown;
}

function silentLog(): Writable {
  return new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
}

function urlOf(server: FastifyInstance): string {
  const address = server.server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return `http://127.0.0.1:${String(port)}`;
}

async function traceOf(path: string, init: RequestInit, status: number): Promise<ReadableSpan[]> {
  return (await traceAt(baseUrl, path, init, status)).spans;
}

async function traceAt(
  base: string,
  path: string,
  init: RequestInit,
  status: number,
): Promise<Trace> {
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  expect(res.status).toBe(status);
  const traceId = res.headers.get("x-request-id") ?? "";
  await eventually(() =>
    exporter
      .getFinishedSpans()
      .find((s) => s.kind === SpanKind.SERVER && s.spanContext().traceId === traceId),
  );
  const spans = exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);
  return { spans, body: text === "" ? null : JSON.parse(text) };
}

function isFastifySpan(span: ReadableSpan): boolean {
  const type = span.attributes["fastify.type"];
  return typeof type === "string" && fastifyTypes.has(type);
}

beforeAll(async () => {
  config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://x",
    MIGRATION_DATABASE_URL: "postgres://x",
    REQUEST_HASH_SECRET: "test-secret",
    DEV_STAND_IN_AUTH: "true",
    SERVER_TIMING: "true",
  });
  telemetry = startTelemetry(config, { spanExporter: exporter, metricsPort: await freePort() });

  const { buildApp } = await import("../../src/app.js");
  app = await buildApp({
    config,
    db: null,
    clock: testClock("2026-12-18T10:00:00Z"),
    random: () => 0.1,
    staffDirectory: { find: (id) => Promise.resolve(id === STAFF_ID ? staff : null) },
    logStream: silentLog(),
  });
  app.get("/api/_test/ok", () => ({ ok: true }));
  app.post("/api/_test/validated", { schema: { body: z.object({ count: z.number() }) } }, () => ({
    ok: true,
  }));
  await app.register(
    (scope, _opts, done) => {
      scope.addHook("onRequest", (_request, _reply, next) => {
        next();
      });
      scope.get("/", () => ({ ok: true }));
      done();
    },
    { prefix: "/_test/unnamed" },
  );
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = urlOf(app);
});

afterAll(async () => {
  await app.close();
  await telemetry.shutdown();
});

describe("span names", { timeout: TEST_LIMIT_MS }, () => {
  it("app hook and handler spans carry readable names on every outcome", async () => {
    const json = { "content-type": "application/json" };
    const spans = [
      ...(await traceOf("/api/_test/ok", { headers: auth }, 200)),
      ...(await traceOf("/api/_test/ok", {}, 401)),
      ...(await traceOf("/api/_test/missing", { headers: auth }, 404)),
      ...(await traceOf("/missing", {}, 404)),
      ...(await traceOf(
        "/api/_test/validated",
        { method: "POST", headers: { ...auth, ...json }, body: JSON.stringify({ count: "x" }) },
        400,
      )),
    ];
    const names = spans.map((s) => s.name);
    expect(names.filter((name) => sourceText.test(name))).toEqual([]);

    const fastifySpans = spans.filter(isFastifySpan);
    expect(fastifySpans.length).toBeGreaterThan(0);
    expect(fastifySpans.map((s) => s.name).filter((name) => !readableName.test(name))).toEqual([]);
    const hookAttributes = fastifySpans.map((s) => String(s.attributes["hook.name"]));
    expect(hookAttributes.filter((name) => !readableName.test(name))).toEqual([]);

    for (const expected of [
      "onRequest - exposeRequestId",
      "onRequest - startServerTiming",
      "onSend - writeServerTiming",
      "onRequest - requireStaffOnApiRoutes",
      "onRequest - requireStaff",
      "notFoundHandler - sendNotFound",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("an anonymous hook in an anonymous plugin still gets a readable span name", async () => {
    const spans = await traceOf("/_test/unnamed", {}, 200);
    const fastifySpans = spans.filter(isFastifySpan);
    expect(fastifySpans.length).toBeGreaterThan(0);
    expect(spans.map((s) => s.name).filter((name) => sourceText.test(name))).toEqual([]);
    expect(fastifySpans.map((s) => s.name).filter((name) => !readableName.test(name))).toEqual([]);
  });
});

describe("span names on the database-backed route groups", { timeout: TEST_LIMIT_MS }, () => {
  const NOW = "2027-01-13T07:00:00Z";
  let database: TestDatabase | undefined;
  let routesApp: FastifyInstance | undefined;
  let routesUrl: string;
  let ids: typeof import("../../src/seed/fixtures.js");

  beforeAll(async () => {
    const postgres = await import("../support/postgres.js");
    ids = await import("../../src/seed/fixtures.js");
    const { buildApp } = await import("../../src/app.js");
    const { seed } = await import("../../src/seed/seed.js");
    const { createStaffDirectory } = await import("../../src/staff/staff-directory.js");
    database = await postgres.startTestDatabase();
    await seed(database.owner.db, Temporal.Instant.from(NOW));
    routesApp = await buildApp({
      config,
      db: database.app.db,
      clock: testClock(NOW),
      random: () => 0.1,
      staffDirectory: createStaffDirectory(database.app.db),
      logStream: silentLog(),
    });
    await routesApp.listen({ port: 0, host: "127.0.0.1" });
    routesUrl = urlOf(routesApp);
  }, TEST_LIMIT_MS);

  afterAll(async () => {
    await routesApp?.close();
    const { stopTestDatabase } = await import("../support/postgres.js");
    await stopTestDatabase(database);
  });

  it("dealerships, availability, booking and cancel spans carry no source text", async () => {
    const headers = { "x-dev-staff-id": ids.RILEY_ID };
    const json = { ...headers, "content-type": "application/json" };
    const riverside = ids.RIVERSIDE_ID;
    const oil = ids.SEED_IDS.serviceTypes.oil;
    const dealerships = await traceAt(routesUrl, "/api/dealerships", { headers }, 200);
    const availability = await traceAt(
      routesUrl,
      `/api/dealerships/${riverside}/availability?serviceTypeId=${oil}&date=2027-01-13`,
      { headers },
      200,
    );
    const booking = await traceAt(
      routesUrl,
      "/api/appointments",
      {
        method: "POST",
        headers: { ...json, "idempotency-key": randomUUID() },
        body: JSON.stringify({
          dealershipId: riverside,
          serviceTypeId: oil,
          localStart: "2027-01-13T10:00",
          vehicle: { identifiers: [{ type: "vin", value: "WVWZZZ1KZ00000001" }] },
          contact: { name: "Span Check", email: "span.check@example.test" },
        }),
      },
      201,
    );
    const appointmentId = z.object({ id: z.uuid() }).parse(booking.body).id;
    const cancel = await traceAt(
      routesUrl,
      `/api/appointments/${appointmentId}/cancel`,
      { method: "POST", headers: json, body: JSON.stringify({ reason: "Span check" }) },
      200,
    );
    const spans = [dealerships, availability, booking, cancel].flatMap((trace) => trace.spans);

    expect(spans.map((s) => s.name).filter((name) => sourceText.test(name))).toEqual([]);
    const fastifySpans = spans.filter(isFastifySpan);
    expect(fastifySpans.length).toBeGreaterThan(0);
    expect(fastifySpans.map((s) => s.name).filter((name) => !readableName.test(name))).toEqual([]);
    const hookAttributes = fastifySpans.map((s) => String(s.attributes["hook.name"]));
    expect(hookAttributes.filter((name) => sourceText.test(name))).toEqual([]);
    expect(hookAttributes.filter((name) => !readableName.test(name))).toEqual([]);
    expect(hookAttributes.filter((name) => name === "apiRoutes - route-handler")).toHaveLength(4);
  });
});
