import { createServer } from "node:net";
import { Writable } from "node:stream";
import { SpanKind } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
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
let app: FastifyInstance;
let baseUrl: string;

async function traceOf(path: string, init: RequestInit, status: number): Promise<ReadableSpan[]> {
  const res = await fetch(`${baseUrl}${path}`, init);
  await res.text();
  expect(res.status).toBe(status);
  const traceId = res.headers.get("x-request-id") ?? "";
  await eventually(() =>
    exporter
      .getFinishedSpans()
      .find((s) => s.kind === SpanKind.SERVER && s.spanContext().traceId === traceId),
  );
  return exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId);
}

function isFastifySpan(span: ReadableSpan): boolean {
  const type = span.attributes["fastify.type"];
  return typeof type === "string" && fastifyTypes.has(type);
}

beforeAll(async () => {
  const config = loadConfig({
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
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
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
  const address = app.server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  baseUrl = `http://127.0.0.1:${String(port)}`;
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
