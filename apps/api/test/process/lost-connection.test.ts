import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { RILEY_ID } from "../../src/seed/fixtures.js";
import { seed } from "../../src/seed/seed.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const TEST_LIMIT_MS = 120_000;
const apiFolder = fileURLToPath(new URL("../../", import.meta.url));
const LogLine = z.looseObject({ msg: z.string().optional(), err: z.unknown().optional() });

let t: TestDatabase;

beforeAll(async () => {
  t = await startTestDatabase();
  await seed(t.owner.db, Temporal.Instant.from("2026-12-16T10:00:00Z"));
});

afterAll(() => stopTestDatabase(t));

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

async function startApi() {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: apiFolder,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      METRICS_PORT: String(await freePort()),
      DATABASE_URL: t.app.url,
      DEV_STAND_IN_AUTH: "true",
      REQUEST_HASH_SECRET: "test-secret",
      LOG_LEVEL: "info",
      TELEMETRY_SHUTDOWN_TIMEOUT_MS: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const closed = once(child, "close");
  const listening = new Promise<void>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      lines.push(line);
      if (line.includes("Server listening")) resolve();
    });
  });
  await Promise.race([
    listening,
    closed.then(() => {
      throw new Error(`the API exited before listening: ${stderr}`);
    }),
  ]);
  return {
    child,
    lines,
    closed,
    get: (path: string) =>
      fetch(`http://127.0.0.1:${String(port)}${path}`, { headers: { "x-dev-staff-id": RILEY_ID } }),
  };
}

async function endSessionsReadingStaff(): Promise<void> {
  await t.owner.db.transaction().execute(async (trx) => {
    await sql`alter table staff_member rename to staff_member_kept`.execute(trx);
    await sql`
      create view staff_member as
      select * from staff_member_kept where pg_terminate_backend(pg_backend_pid())
    `.execute(trx);
  });
}

async function restoreStaff(): Promise<void> {
  await t.owner.db.transaction().execute(async (trx) => {
    await sql`drop view staff_member`.execute(trx);
    await sql`alter table staff_member_kept rename to staff_member`.execute(trx);
  });
}

describe("the running API", () => {
  it(
    "outlives a connection Postgres ends during a staff lookup",
    async () => {
      const api = await startApi();
      try {
        await endSessionsReadingStaff();
        const failed = await api.get("/api/nothing");
        expect(failed.status).toBe(500);
        const body = await failed.text();
        expect(JSON.parse(body)).toMatchObject({ code: "INTERNAL", detail: "Unexpected error" });
        expect(body).not.toMatch(/connection|terminat/i);
        await restoreStaff();
        expect((await api.get("/api/nothing")).status).toBe(404);
        expect((await api.get("/ready")).status).toBe(200);
        expect(api.child.exitCode).toBeNull();
      } finally {
        api.child.kill("SIGTERM");
        await api.closed;
      }
      expect(api.child.exitCode).toBe(0);
      const logged = api.lines.map((line) => LogLine.parse(JSON.parse(line)));
      expect(logged.filter((line) => line.msg === "database connection lost")).toEqual([
        expect.objectContaining({ err: { type: "error", code: "57P01" } }),
      ]);
      expect(api.lines.join("\n")).not.toContain("Riley");
    },
    TEST_LIMIT_MS,
  );
});
