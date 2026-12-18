import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateToLatest } from "../../src/db/migrate.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;

const INSUFFICIENT_PRIVILEGE = "42501";
const refused = { code: INSUFFICIENT_PRIVILEGE };

function failureOf(query: Promise<unknown>): Promise<unknown> {
  return query.then(
    () => null,
    (err: unknown) => err,
  );
}

async function insertGroup(name: string): Promise<string> {
  const id = randomUUID();
  await t.app.db.insertInto("dealer_group").values({ id, name, region: "uk" }).execute();
  return id;
}

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

describe("the app database user", () => {
  it("is a login role with no superuser, role, database or row-security bypass rights", async () => {
    const { rows } = await sql<Record<string, unknown>>`
      select current_user as name, rolsuper, rolcreaterole, rolcreatedb, rolreplication,
        rolbypassrls
      from pg_roles where rolname = current_user
    `.execute(t.app.db);
    expect(rows).toEqual([
      {
        name: "app",
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: false,
      },
    ]);
  });

  it("is refused create table", async () => {
    expect(await failureOf(sql`create table intruder (id int)`.execute(t.app.db))).toMatchObject(
      refused,
    );
  });

  it("is refused create temporary table", async () => {
    expect(
      await failureOf(sql`create temporary table intruder (id int)`.execute(t.app.db)),
    ).toMatchObject(refused);
  });

  it("is refused alter table", async () => {
    expect(
      await failureOf(sql`alter table dealer_group add column intruder int`.execute(t.app.db)),
    ).toMatchObject(refused);
  });

  it("is refused drop table", async () => {
    await sql`create table drop_target (id int)`.execute(t.owner.db);
    try {
      expect(await failureOf(sql`drop table drop_target`.execute(t.app.db))).toMatchObject(refused);
    } finally {
      await sql`drop table if exists drop_target`.execute(t.owner.db);
    }
  });

  it("is refused delete", async () => {
    const id = await insertGroup("Delete target");
    expect(
      await failureOf(t.app.db.deleteFrom("dealer_group").where("id", "=", id).execute()),
    ).toMatchObject(refused);
    expect(
      await t.owner.db.selectFrom("dealer_group").select("id").where("id", "=", id).execute(),
    ).toEqual([{ id }]);
  });

  it("is refused truncate", async () => {
    expect(await failureOf(sql`truncate table audit_entry`.execute(t.app.db))).toMatchObject(
      refused,
    );
  });

  it("inserts a row, reads it back and updates it", async () => {
    const id = await insertGroup("Written by the app");
    expect(
      await t.app.db.selectFrom("dealer_group").select("name").where("id", "=", id).execute(),
    ).toEqual([{ name: "Written by the app" }]);
    await t.app.db
      .updateTable("dealer_group")
      .set({ name: "Renamed by the app" })
      .where("id", "=", id)
      .execute();
    expect(
      await t.app.db.selectFrom("dealer_group").select("name").where("id", "=", id).execute(),
    ).toEqual([{ name: "Renamed by the app" }]);
  });

  it("writes an audit entry, drawing its id from the identity sequence", async () => {
    const groupId = await insertGroup("Audited group");
    const staffId = randomUUID();
    await t.app.db
      .insertInto("staff_member")
      .values({ id: staffId, dealer_group_id: groupId, display_name: "Riley" })
      .execute();
    const entry = await t.app.db
      .insertInto("audit_entry")
      .values({
        dealer_group_id: groupId,
        actor_staff_id: staffId,
        channel: "staff",
        request_id: "req-1",
        entity_type: "appointment",
        entity_id: randomUUID(),
        action: "created",
        changes: JSON.stringify({}),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(
      await t.app.db.selectFrom("audit_entry").select("id").where("id", "=", entry.id).execute(),
    ).toEqual([{ id: entry.id }]);
  });

  describe.each([
    {
      table: "kysely_migration",
      insert: sql`insert into kysely_migration (name, timestamp) values ('intruder', 'now')`,
      update: sql`update kysely_migration set timestamp = timestamp`,
      deleteAll: sql`delete from kysely_migration`,
      truncate: sql`truncate table kysely_migration`,
      selectAll: sql`select * from kysely_migration`,
    },
    {
      table: "kysely_migration_lock",
      insert: sql`insert into kysely_migration_lock (id, is_locked) values ('intruder', 0)`,
      update: sql`update kysely_migration_lock set is_locked = 1`,
      deleteAll: sql`delete from kysely_migration_lock`,
      truncate: sql`truncate table kysely_migration_lock`,
      selectAll: sql`select * from kysely_migration_lock`,
    },
  ])("on the migration table $table", ({ insert, update, deleteAll, truncate, selectAll }) => {
    it.each([
      ["insert", insert],
      ["update", update],
      ["delete", deleteAll],
      ["truncate", truncate],
    ])("is refused %s", async (_action, statement) => {
      expect(await failureOf(statement.execute(t.app.db))).toMatchObject(refused);
    });

    it("can read every row the owner sees", async () => {
      const asOwner = await selectAll.execute(t.owner.db);
      expect(asOwner.rows.length).toBeGreaterThan(0);
      expect((await selectAll.execute(t.app.db)).rows).toEqual(asOwner.rows);
    });

    it("stays refused insert and update after a later migrate run", async () => {
      await migrateToLatest(t.owner.url);
      expect(await failureOf(insert.execute(t.app.db))).toMatchObject(refused);
      expect(await failureOf(update.execute(t.app.db))).toMatchObject(refused);
      expect((await selectAll.execute(t.app.db)).rows.length).toBeGreaterThan(0);
    });
  });

  it("gets the same rights on a table the owner creates later", async () => {
    await sql`
      create table later_addition (
        id bigint generated always as identity primary key,
        note text not null
      )
    `.execute(t.owner.db);
    try {
      await sql`insert into later_addition (note) values ('added by the app')`.execute(t.app.db);
      expect(
        (await sql<{ note: string }>`select note from later_addition`.execute(t.app.db)).rows,
      ).toEqual([{ note: "added by the app" }]);
      expect(await failureOf(sql`delete from later_addition`.execute(t.app.db))).toMatchObject(
        refused,
      );
    } finally {
      await sql`drop table later_addition`.execute(t.owner.db);
    }
  });
});
