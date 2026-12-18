import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/kysely.js";
import { createPool, parseDbInstant } from "../../src/db/pool.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

describe("driver type parsers", () => {
  it("runs in a zone far from UTC", () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("Pacific/Kiritimati");
  });

  it("dates come back as strings", async () => {
    const { rows } = await sql<{ a: unknown; b: unknown; c: unknown }>`
      select now()::timestamptz as a, current_date as b, now()::timestamp as c
    `.execute(t.app.db);
    const [row] = rows;
    expect(typeof row.a).toBe("string");
    expect(typeof row.b).toBe("string");
    expect(typeof row.c).toBe("string");
  });

  it("driver timestamptz text parses to an instant", async () => {
    const { rows } = await sql<{ a: string }>`
      select '2026-03-29 01:30:00+00'::timestamptz as a
    `.execute(t.app.db);
    const [row] = rows;
    expect(row.a).toBe("2026-03-29 01:30:00+00");
    expect(parseDbInstant(row.a).toString()).toBe("2026-03-29T01:30:00Z");
  });

  it("date arrays come back as text", async () => {
    const { rows } = await sql<{ a: unknown; b: unknown; c: unknown }>`
      select array[now()]::timestamptz[] as a, array[current_date] as b,
        array[now()::timestamp] as c
    `.execute(t.app.db);
    const [row] = rows;
    expect(row.a).toBeTypeOf("string");
    expect(row.b).toBeTypeOf("string");
    expect(row.c).toBeTypeOf("string");
  });

  it("sessions use UTC whatever the server's default zone", async () => {
    const database = new URL(t.app.url).pathname.slice(1);
    await sql`alter database ${sql.id(database)} set timezone = 'Pacific/Kiritimati'`.execute(
      t.owner.db,
    );
    const db = createDb(createPool(t.app.url, { max: 1, connectionTimeoutMillis: 5000 }));
    try {
      const { rows } = await sql<{ a: string; zone: string }>`
        select '2026-03-29 01:30:00+00'::timestamptz as a, current_setting('TimeZone') as zone
      `.execute(db);
      expect(rows).toEqual([{ a: "2026-03-29 01:30:00+00", zone: "UTC" }]);
    } finally {
      await db.destroy();
      await sql`alter database ${sql.id(database)} reset timezone`.execute(t.owner.db);
    }
  });
});
