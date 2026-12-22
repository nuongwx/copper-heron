import { connect, type AddressInfo } from "node:net";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { StaffMember } from "../../src/http/stand-in-staff.js";
import { testClock } from "../../src/time/clock.js";

const STAFF_ID = "3f1c2b6e-8a4d-4e0b-9c57-1d2e3f4a5b6c";
const staff: StaffMember = {
  id: STAFF_ID,
  dealerGroupId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  displayName: "Riley Example",
  dealershipIds: [],
};

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function listening(devStandInAuth: boolean): Promise<FastifyInstance> {
  const config = {
    ...loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      MIGRATION_DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
    }),
    devStandInAuth,
  };
  const app = await buildApp({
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
  apps.push(app);
  app.get("/api/_test/ping", (request) => ({ staffId: request.staff.id }));
  app.get("/api/_test/items/:id", () => ({ ok: true }));
  await app.listen({ port: 0, host: "127.0.0.1" });
  return app;
}

function parse(raw: string): RawResponse {
  const [head = "", body = ""] = raw.split("\r\n\r\n");
  const [statusLine = "", ...headerLines] = head.split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const separator = line.indexOf(":");
    headers[line.slice(0, separator).toLowerCase()] = line.slice(separator + 1).trim();
  }
  return { status: Number(statusLine.split(" ")[1]), headers, body };
}

function rawGet(
  app: FastifyInstance,
  target: string,
  extraHeaders: Record<string, string> = {},
): Promise<RawResponse> {
  const { port } = app.server.address() as AddressInfo;
  const headerText = Object.entries(extraHeaders)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headerText}Connection: close\r\n\r\n`,
      );
    });
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      raw += chunk;
    });
    socket.on("end", () => {
      resolve(parse(raw));
    });
    socket.on("error", reject);
  });
}

const routedPingTargets = [
  "http://127.0.0.1/api/_test/ping",
  "http://elsewhere.example/api/_test/ping?x=1",
  "HTTP://a/api/_test/ping",
  "/%61pi/_test/ping",
];

describe("staff gate follows the routed path", () => {
  for (const devStandInAuth of [true, false]) {
    it(`non-canonical targets for an api route need staff (stand-in ${String(devStandInAuth)})`, async () => {
      const app = await listening(devStandInAuth);
      for (const target of routedPingTargets) {
        const res = await rawGet(app, target);
        expect({ target, status: res.status }).toEqual({ target, status: 401 });
        expect(JSON.parse(res.body)).toMatchObject({ code: "AUTH_REQUIRED" });
      }
    });
  }

  it("non-canonical targets for an unknown api path are 401 without staff and 404 with", async () => {
    const app = await listening(true);
    for (const target of ["http://x/api/nothing", "/%61pi/nothing"]) {
      const anonymous = await rawGet(app, target);
      expect({ target, status: anonymous.status }).toEqual({ target, status: 401 });
      const authed = await rawGet(app, target, { "x-dev-staff-id": STAFF_ID });
      expect({ target, status: authed.status }).toEqual({ target, status: 404 });
      expect(JSON.parse(authed.body)).toMatchObject({ code: "NOT_FOUND" });
    }
  });

  it("a staff member reaches the api route through an absolute-form target", async () => {
    const app = await listening(true);
    const res = await rawGet(app, "http://127.0.0.1/api/_test/ping", {
      "x-dev-staff-id": STAFF_ID,
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ staffId: STAFF_ID });
  });
});

describe("request targets the router refuses", () => {
  for (const target of ["/api/%zz", "/%zz", `/api/_test/items/${"a".repeat(150)}`]) {
    it(`${target.slice(0, 24)} answers problem json with a request id`, async () => {
      const app = await listening(true);
      const res = await rawGet(app, target);
      expect(res.status).toBe(400);
      expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
      expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f]{32}$/);
      const body = JSON.parse(res.body) as Record<string, unknown>;
      expect(body).toMatchObject({
        code: "VALIDATION_FAILED",
        status: 400,
        requestId: res.headers["x-request-id"],
      });
      expect(res.body).not.toContain(target);
    });
  }
});
