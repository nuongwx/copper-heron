import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDbInstant } from "../../src/db/pool.js";
import { startTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(async () => {
  await t.stop();
});

describe("driver type parsers", () => {
  it("runs in a zone far from UTC", () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("Pacific/Kiritimati");
  });

  it("dates come back as strings", async () => {
    const { rows } = await sql<{ a: unknown; b: unknown; c: unknown }>`
      select now()::timestamptz as a, current_date as b, now()::timestamp as c
    `.execute(t.db);
    const [row] = rows;
    expect(typeof row.a).toBe("string");
    expect(typeof row.b).toBe("string");
    expect(typeof row.c).toBe("string");
  });

  it("driver timestamptz text parses to an instant", async () => {
    const { rows } = await sql<{ a: string }>`
      select '2026-03-29 01:30:00+00'::timestamptz as a
    `.execute(t.db);
    const [row] = rows;
    expect(row.a).toBe("2026-03-29 01:30:00+00");
    expect(parseDbInstant(row.a).toString()).toBe("2026-03-29T01:30:00Z");
  });
});
