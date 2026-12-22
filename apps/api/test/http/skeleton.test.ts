import { Writable } from "node:stream";
import { DatabaseError } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp, type AppDeps } from "../../src/app.js";
import { isBusyError } from "../../src/http/busy.js";
import { recordDb, recordLock } from "../../src/http/timing-context.js";
import { loadConfig } from "../../src/config.js";
import { testClock } from "../../src/time/clock.js";
import type { StaffDirectory, StaffMember } from "../../src/http/stand-in-staff.js";
import type { FastifyInstance } from "fastify";

const RILEY_ID = "3f1c2b6e-8a4d-4e0b-9c57-1d2e3f4a5b6c";
const riley: StaffMember = {
  id: RILEY_ID,
  dealerGroupId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  displayName: "Riley Example",
  dealershipIds: [],
};
const directory: StaffDirectory = {
  find: (id) => Promise.resolve(id === RILEY_ID ? riley : null),
};
const auth = { "x-dev-staff-id": RILEY_ID };

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(...chunk.toString().split("\n").filter(Boolean));
      cb();
    },
  });
  return { lines, stream };
}

const apps: FastifyInstance[] = [];
async function make(
  overrides: Partial<ReturnType<typeof loadConfig>> = {},
  extra?: Partial<AppDeps>,
) {
  const logs = capture();
  const config = {
    ...loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      MIGRATION_DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
      DEV_STAND_IN_AUTH: "true",
      LOG_LEVEL: "debug",
    }),
    ...overrides,
  };
  const app = await buildApp({
    config,
    db: null,
    clock: testClock("2026-12-18T10:00:00Z"),
    random: () => 0.1,
    staffDirectory: directory,
    logStream: logs.stream,
    ...extra,
  });
  apps.push(app);
  return { app, logs };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe("api skeleton", () => {
  it("unknown route returns problem json", async () => {
    const { app } = await make();
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    const body = res.json<{ code: string; requestId: string }>();
    expect(body.code).toBe("NOT_FOUND");
    expect(body.requestId).toBe(res.headers["x-request-id"]);
  });

  it("missing stand-in header returns 401", async () => {
    const { app } = await make();
    app.get("/api/_test/ping", () => ({ ok: true }));
    await app.ready();
    const missing = await app.inject({ method: "GET", url: "/api/_test/ping" });
    expect(missing.statusCode).toBe(401);
    expect(missing.json<{ code: string }>().code).toBe("AUTH_REQUIRED");
    const bad = await app.inject({
      method: "GET",
      url: "/api/_test/ping",
      headers: { "x-dev-staff-id": "not-a-uuid" },
    });
    expect(bad.statusCode).toBe(401);
    const unknown = await app.inject({
      method: "GET",
      url: "/api/_test/ping",
      headers: { "x-dev-staff-id": "11111111-1111-4111-8111-111111111111" },
    });
    expect(unknown.statusCode).toBe(401);
    const ok = await app.inject({ method: "GET", url: "/api/_test/ping", headers: auth });
    expect(ok.statusCode).toBe(200);
    const unknownApi = await app.inject({ method: "GET", url: "/api/nothing" });
    expect(unknownApi.statusCode).toBe(401);
    const unknownApiAuthed = await app.inject({
      method: "GET",
      url: "/api/nothing",
      headers: auth,
    });
    expect(unknownApiAuthed.statusCode).toBe(404);
  });

  it("every api request is 401 when stand-in auth is off", async () => {
    const { app } = await make({ devStandInAuth: false });
    app.get("/api/_test/ping", () => ({ ok: true }));
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/api/_test/ping", headers: auth });
    expect(res.statusCode).toBe(401);
  });

  it("log lines name the staff member", async () => {
    const { app, logs } = await make();
    app.get("/api/_test/ping", (req) => {
      req.log.info("inside handler");
      return { ok: true };
    });
    await app.ready();
    await app.inject({ method: "GET", url: "/api/_test/ping", headers: auth });
    const parsed = logs.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const handlerLine = parsed.find((l) => l.msg === "inside handler");
    const completed = parsed.find((l) => l.msg === "request completed");
    expect(handlerLine?.staffId).toBe(RILEY_ID);
    expect(completed?.staffId).toBe(RILEY_ID);
    expect(parsed.every((l) => typeof l.reqId === "string")).toBe(true);
    expect(logs.lines.join("\n")).not.toContain("Riley");
  });

  it("request logs carry no client address", async () => {
    const { app, logs } = await make();
    await app.ready();
    await app.inject({ method: "GET", url: "/health", remoteAddress: "203.0.113.7" });
    const text = logs.lines.join("\n");
    expect(text).toContain("incoming request");
    expect(text).not.toContain("203.0.113.7");
    expect(text).not.toContain("remoteAddress");
    expect(text).not.toContain("remotePort");
  });

  it("request id is a trace-shaped id and incoming header is ignored", async () => {
    const { app } = await make();
    await app.ready();
    const res = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-request-id": "abc" },
    });
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f]{32}$/);
  });

  it("malformed json is 400 without echo", async () => {
    const { app, logs } = await make();
    app.post("/api/_test/echo", (req) => req.body);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/api/_test/echo",
      headers: { ...auth, "content-type": "application/json" },
      payload: "{bad-SECRET",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe("VALIDATION_FAILED");
    expect(res.body).not.toContain("SECRET");
    expect(logs.lines.join("\n")).not.toContain("SECRET");
    const empty = await app.inject({
      method: "POST",
      url: "/api/_test/echo",
      headers: { ...auth, "content-type": "application/json" },
      payload: "",
    });
    expect(empty.statusCode).toBe(400);
  });

  it("unsupported media type is 415", async () => {
    const { app } = await make();
    app.post("/api/_test/echo", (req) => req.body);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/api/_test/echo",
      headers: { ...auth, "content-type": "application/xml" },
      payload: "<a/>",
    });
    expect(res.statusCode).toBe(415);
    expect(res.json<{ code: string }>().code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("busy errors answer 503", async () => {
    const { app } = await make();
    app.get("/api/_test/connect", () => {
      throw new Error("timeout exceeded when trying to connect");
    });
    app.get("/api/_test/terminated", () => {
      throw new Error("Connection terminated due to connection timeout");
    });
    app.get("/api/_test/lock", () => {
      throw Object.assign(new Error("lock not available"), { code: "55P03" });
    });
    await app.ready();
    for (const path of ["connect", "terminated", "lock"]) {
      const res = await app.inject({ method: "GET", url: `/api/_test/${path}`, headers: auth });
      expect(res.statusCode).toBe(503);
      expect(res.json<{ code: string }>().code).toBe("RESOURCE_BUSY");
      expect(["1", "2"]).toContain(res.headers["retry-after"]);
      expect(res.json<{ detail: string }>().detail).toBe("Busy, retry shortly");
    }
    expect(isBusyError(new Error("other"))).toBe(false);
  });

  it("database error detail stays out of logs", async () => {
    const { app, logs } = await make();
    app.get("/api/_test/db", () => {
      const err = new DatabaseError("duplicate key", 100, "error");
      err.detail = "Key (email)=(secret@example.test) already exists.";
      err.code = "23505";
      err.severity = "ERROR";
      throw err;
    });
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/api/_test/db", headers: auth });
    expect(res.statusCode).toBe(500);
    expect(logs.lines.some((l) => l.includes("23505"))).toBe(true);
    expect(logs.lines.join("\n")).not.toContain("secret@example.test");
  });

  it("system errors with a code are logged with message and stack", async () => {
    const { app, logs } = await make();
    app.get("/api/_test/pipe", () => {
      throw Object.assign(new Error("pipe-broke-marker"), { code: "EPIPE" });
    });
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/api/_test/pipe", headers: auth });
    expect(res.statusCode).toBe(500);
    const failure = logs.lines
      .map((l) => JSON.parse(l) as { msg?: string; err?: { message?: string; stack?: string } })
      .find((l) => l.msg === "request failed");
    expect(failure?.err?.message).toBe("pipe-broke-marker");
    expect(failure?.err?.stack).toContain("pipe-broke-marker");
    expect(failure?.err?.stack).toMatch(/\n\s+at /);
  });

  it("oversized body returns 413", async () => {
    const { app } = await make();
    app.post("/api/_test/echo", (req) => req.body);
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/api/_test/echo",
      headers: { ...auth, "content-type": "application/json" },
      payload: JSON.stringify({ pad: "x".repeat(17 * 1024) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json<{ code: string }>().code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("validation error lists paths without values", async () => {
    const { app, logs } = await make();
    app.post("/api/_test/validate", { schema: { body: z.object({ email: z.email() }) } }, () => ({
      ok: true,
    }));
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/api/_test/validate",
      headers: auth,
      payload: { email: "not-an-email-SECRET" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).not.toContain("SECRET");
    const body = res.json<{ code: string; errors: { path: string; message: string }[] }>();
    expect(body.code).toBe("VALIDATION_FAILED");
    expect(body.errors[0]?.path).toBe("email");
    expect(logs.lines.join("\n")).not.toContain("SECRET");
  });

  it("thrown error hides internals", async () => {
    const { app } = await make();
    app.get("/api/_test/boom", () => {
      throw new Error('relation "x" does not exist');
    });
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/api/_test/boom", headers: auth });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("relation");
    expect(res.json<{ code: string; detail: string }>()).toMatchObject({
      code: "INTERNAL",
      detail: "Unexpected error",
    });
  });

  it("server timing header present only when enabled", async () => {
    const on = await make({ serverTiming: true });
    on.app.get("/api/_test/timed", () => {
      recordDb(12.34);
      recordLock(4.5);
      return { ok: true };
    });
    await on.app.ready();
    const res = await on.app.inject({ method: "GET", url: "/api/_test/timed", headers: auth });
    expect(res.headers["server-timing"]).toBe("db;dur=12.3, lock;dur=4.5");

    const off = await make({ serverTiming: false });
    off.app.get("/api/_test/timed", () => {
      recordDb(12.34);
      return { ok: true };
    });
    await off.app.ready();
    const res2 = await off.app.inject({ method: "GET", url: "/api/_test/timed", headers: auth });
    expect(res2.headers["server-timing"]).toBeUndefined();
  });

  it("health ok", async () => {
    const { app } = await make();
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("ready reports not_ready without a database", async () => {
    const { app } = await make();
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ status: string }>().status).toBe("not_ready");
  });

  it("openapi json served", async () => {
    const { app } = await make();
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ openapi: string }>().openapi).toMatch(/^3\./);
  });
});
