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
const auth = { "x-dev-staff-id": STAFF_ID };

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function countingApp(): Promise<{ app: FastifyInstance; lookups: string[] }> {
  const lookups: string[] = [];
  const app = await buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      MIGRATION_DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
      DEV_STAND_IN_AUTH: "true",
    }),
    db: null,
    clock: testClock("2026-12-18T10:00:00Z"),
    random: () => 0.1,
    staffDirectory: {
      find: (id) => {
        lookups.push(id);
        return Promise.resolve(id === STAFF_ID ? staff : null);
      },
    },
    logStream: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
  apps.push(app);
  app.get("/api/_test/ping", (request) => ({ staffId: request.staff.id }));
  await app.register(
    (api, _opts, done) => {
      api.get("/_test/nested", (request) => ({ staffId: request.staff.id }));
      done();
    },
    { prefix: "/api" },
  );
  return { app, lookups };
}

describe("staff lookup per request", () => {
  for (const url of ["/api/_test/ping", "/api/_test/nested", "/%61pi/_test/ping"]) {
    it(`a routed request to ${url} looks the staff member up once`, async () => {
      const { app, lookups } = await countingApp();
      const res = await app.inject({ method: "GET", url, headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ staffId: STAFF_ID });
      expect(lookups).toEqual([STAFF_ID]);
    });
  }

  it("an unknown api path looks the staff member up at most once", async () => {
    const { app, lookups } = await countingApp();
    for (const url of ["/api/nothing", "/%61pi/nothing", "/api"]) {
      lookups.length = 0;
      const res = await app.inject({ method: "GET", url, headers: auth });
      expect({ url, status: res.statusCode }).toEqual({ url, status: 404 });
      expect({ url, atMostOne: lookups.length <= 1 }).toEqual({ url, atMostOne: true });
    }
  });

  it("a path outside the api never looks the staff member up", async () => {
    const { app, lookups } = await countingApp();
    const res = await app.inject({ method: "GET", url: "/health", headers: auth });
    expect(res.statusCode).toBe(200);
    expect(lookups).toEqual([]);
  });
});
