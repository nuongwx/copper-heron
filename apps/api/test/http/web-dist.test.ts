import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { StaffDirectory, StaffMember } from "../../src/http/stand-in-staff.js";
import { testClock } from "../../src/time/clock.js";

const STAFF_ID = "3f1c2b6e-8a4d-4e0b-9c57-1d2e3f4a5b6c";
const UNKNOWN_STAFF_ID = "3f1c2b6e-8a4d-4e0b-9c57-1d2e3f4a5bff";
const staff: StaffMember = {
  id: STAFF_ID,
  dealerGroupId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  displayName: "Staff Example",
  dealershipIds: [],
};
const directory: StaffDirectory = {
  find: (id) => Promise.resolve(id === STAFF_ID ? staff : null),
};

const PAGE_MARKER = '<div id="root"></div>';
const SCRIPT_BODY = "export const loaded = true;";
const webSource = new URL("../../../web/", import.meta.url);

let webDist = "";
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  webDist = await mkdtemp(join(tmpdir(), "web-dist-"));
  await mkdir(join(webDist, "assets"));
  await writeFile(
    join(webDist, "index.html"),
    `<!doctype html><html><body>${PAGE_MARKER}</body></html>`,
  );
  await writeFile(join(webDist, "assets", "index.js"), SCRIPT_BODY);
});

afterAll(async () => {
  await rm(webDist, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function make(env: Record<string, string> = {}): Promise<FastifyInstance> {
  const app = await buildApp({
    config: loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://x",
      REQUEST_HASH_SECRET: "test-secret",
      DEV_STAND_IN_AUTH: "true",
      LOG_LEVEL: "silent",
      ...env,
    }),
    db: null,
    clock: testClock("2026-12-18T10:00:00Z"),
    random: () => 0.1,
    staffDirectory: directory,
  });
  apps.push(app);
  await app.ready();
  return app;
}

describe("web build served by the api", () => {
  it("serves the page at / and its assets without a staff header", async () => {
    const app = await make({ WEB_DIST: webDist });

    const page = await app.inject({ method: "GET", url: "/" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toMatch(/^text\/html/);
    expect(page.body).toContain(PAGE_MARKER);

    const script = await app.inject({ method: "GET", url: "/assets/index.js" });
    expect(script.statusCode).toBe(200);
    expect(script.headers["content-type"]).toMatch(/javascript/);
    expect(script.body).toBe(SCRIPT_BODY);
  });

  it("serves the icon that the web page links to", async () => {
    const sourcePage = await readFile(new URL("index.html", webSource), "utf8");
    const iconPath = /<link rel="icon"[^>]* href="([^"]+)"/.exec(sourcePage)?.[1];
    if (iconPath === undefined) throw new Error("the web page links to no icon");
    await cp(new URL("public/", webSource), webDist, { recursive: true });
    const app = await make({ WEB_DIST: webDist });

    const icon = await app.inject({ method: "GET", url: iconPath });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers["content-type"]).toMatch(/^image\//);
  });

  it("keeps the staff gate on unknown api paths", async () => {
    const app = await make({ WEB_DIST: webDist });

    const anonymous = await app.inject({ method: "GET", url: "/api/nothing" });
    expect(anonymous.statusCode).toBe(401);

    const unknown = await app.inject({
      method: "GET",
      url: "/api/nothing",
      headers: { "x-dev-staff-id": UNKNOWN_STAFF_ID },
    });
    expect(unknown.statusCode).toBe(401);

    const known = await app.inject({
      method: "GET",
      url: "/api/nothing",
      headers: { "x-dev-staff-id": STAFF_ID },
    });
    expect(known.statusCode).toBe(404);
    expect(known.headers["content-type"]).toMatch(/^application\/problem\+json/);
  });

  it("answers a missing file with the problem 404", async () => {
    const app = await make({ WEB_DIST: webDist });

    const missing = await app.inject({ method: "GET", url: "/missing.html" });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["content-type"]).toMatch(/^application\/problem\+json/);
  });

  it("serves no page when WEB_DIST is unset", async () => {
    const app = await make();

    const page = await app.inject({ method: "GET", url: "/" });
    expect(page.statusCode).toBe(404);
    expect(page.headers["content-type"]).toMatch(/^application\/problem\+json/);
  });
});
