import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateToLatest } from "../../src/db/migrate.js";
import type { Database } from "../../src/db/schema.js";
import {
  migrateThrough,
  startTestDatabase,
  stopTestDatabase,
  type TestDatabase,
} from "../support/postgres.js";

let t: TestDatabase;

const INSUFFICIENT_PRIVILEGE = "42501";
const refused = { code: INSUFFICIENT_PRIVILEGE };

function failureOf(query: Promise<unknown>): Promise<unknown> {
  return query.then(
    () => null,
    (err: unknown) => err,
  );
}

async function rightsOf(role: string, table: string): Promise<string[]> {
  const { rows } = await sql<{ right: string }>`
    select "right" from unnest(array['DELETE', 'INSERT', 'SELECT', 'TRUNCATE', 'UPDATE']) as "right"
    where has_table_privilege(${role}, ${table}, "right")
    order by "right"
  `.execute(t.owner.db);
  return rows.map((row) => row.right);
}

async function lockWaiter(): Promise<void> {
  for (;;) {
    const { rows } = await sql`
      select from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()
    `.execute(t.owner.db);
    if (rows.length > 0) return;
  }
}

async function insertGroup(name: string): Promise<string> {
  const id = randomUUID();
  await t.app.db.insertInto("dealer_group").values({ id, name, region: "uk" }).execute();
  return id;
}

async function insertAuditEntry(db: Kysely<Database>): Promise<string> {
  const groupId = randomUUID();
  const staffId = randomUUID();
  await db
    .insertInto("dealer_group")
    .values({ id: groupId, name: "Audited group", region: "uk" })
    .execute();
  await db
    .insertInto("staff_member")
    .values({ id: staffId, dealer_group_id: groupId, display_name: "Riley" })
    .execute();
  const { id } = await db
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
  return id;
}

async function auditActions(db: Kysely<Database>, id: string): Promise<string[]> {
  const rows = await db.selectFrom("audit_entry").select("action").where("id", "=", id).execute();
  return rows.map((row) => row.action);
}

const auditRewrites = [
  ["update", sql`update audit_entry set action = 'rewritten'`],
  ["update of one column", sql`update audit_entry set changes = '{}'`],
  ["delete", sql`delete from audit_entry`],
  ["truncate", sql`truncate table audit_entry`],
] as const;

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
    const id = await insertAuditEntry(t.app.db);
    expect(
      await t.app.db.selectFrom("audit_entry").select("id").where("id", "=", id).execute(),
    ).toEqual([{ id }]);
  });

  describe("on the audit trail", () => {
    it.each(auditRewrites)("is refused %s", async (_action, statement) => {
      const id = await insertAuditEntry(t.app.db);
      expect(await failureOf(statement.execute(t.app.db))).toMatchObject(refused);
      expect(await auditActions(t.app.db, id)).toEqual(["created"]);
    });

    it("stays refused after a later migrate run, and can still insert and read", async () => {
      await migrateToLatest(t.owner.url);
      for (const [, statement] of auditRewrites) {
        expect(await failureOf(statement.execute(t.app.db))).toMatchObject(refused);
      }
      expect(await auditActions(t.app.db, await insertAuditEntry(t.app.db))).toEqual(["created"]);
    });

    it("a migrate run withdraws updates from every role, column rights and re-grants included", async () => {
      await sql`create role renamed_api`.execute(t.owner.db);
      await sql`create role column_writer`.execute(t.owner.db);
      await sql`create role second_hand`.execute(t.owner.db);
      await sql`grant select, insert, update on audit_entry to renamed_api with grant option`.execute(
        t.owner.db,
      );
      await sql`grant update (action) on audit_entry to column_writer`.execute(t.owner.db);
      await sql`grant update (changes) on audit_entry to public`.execute(t.owner.db);
      await t.owner.db.connection().execute(async (owner) => {
        await sql`set role renamed_api`.execute(owner);
        await sql`grant update on audit_entry to second_hand`.execute(owner);
        await sql`reset role`.execute(owner);
      });
      const roles = ["app", "renamed_api", "column_writer", "second_hand"];
      const updaters = async () => {
        const { rows } = await sql<{ role: string }>`
          select role from unnest(${roles}::text[]) as role
          where has_any_column_privilege(role, 'audit_entry', 'UPDATE')
        `.execute(t.owner.db);
        return rows.map((row) => row.role);
      };
      expect(await updaters()).toEqual(roles);

      await migrateToLatest(t.owner.url);

      expect(await updaters()).toEqual([]);
      expect(await rightsOf("renamed_api", "audit_entry")).toEqual(["INSERT", "SELECT"]);
    });

    it.each([
      { table: "audit_entry", kept: ["INSERT", "SELECT"] },
      { table: "kysely_migration", kept: ["SELECT"] },
      { table: "kysely_migration_lock", kept: ["SELECT"] },
    ])("a migrate run leaves only $kept on $table to a role granted more", async (expected) => {
      const role = `Role "of" ${expected.table}; x`;
      const table = sql.table(expected.table);
      await sql`create role ${sql.id(role)}`.execute(t.owner.db);
      await sql`
        grant select, insert, update, delete, truncate on ${table} to ${sql.id(role)}
      `.execute(t.owner.db);
      expect(await rightsOf(role, expected.table)).toEqual([
        "DELETE",
        "INSERT",
        "SELECT",
        "TRUNCATE",
        "UPDATE",
      ]);
      await migrateToLatest(t.owner.url);
      expect(await rightsOf(role, expected.table)).toEqual(expected.kept);
    });

    it("loses its updates even when the withdrawal on the migration tables fails", async () => {
      await sql`grant update on audit_entry to app`.execute(t.owner.db);
      await sql`
        create function refuse_revoke() returns event_trigger language plpgsql as $$
        begin
          if current_query() like '%kysely_migration%' then raise exception 'refused'; end if;
        end $$
      `.execute(t.owner.db);
      await sql`
        create event trigger refuse_revoke on ddl_command_start when tag in ('REVOKE')
        execute function refuse_revoke()
      `.execute(t.owner.db);
      try {
        await expect(migrateToLatest(t.owner.url)).rejects.toThrow("refused");
      } finally {
        await sql`drop event trigger refuse_revoke`.execute(t.owner.db);
      }
      expect(await rightsOf("app", "audit_entry")).toEqual(["INSERT", "SELECT"]);
    });

    it("a migrate run waits for another one that is withdrawing rights", async () => {
      const other = await t.owner.pool.connect();
      try {
        await other.query("begin");
        await other.query("select from kysely_migration_lock for update");
        await other.query("revoke update on audit_entry from app");
        const migrating = failureOf(migrateToLatest(t.owner.url));
        await lockWaiter();
        await other.query("commit");
        expect(await migrating).toBeNull();
      } finally {
        other.release();
      }
    });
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

describe("a database that ran the first four migrations and holds audit entries", () => {
  let upgraded: TestDatabase;

  beforeAll(async () => {
    upgraded = await startTestDatabase({ migrated: false });
    await migrateThrough(upgraded.owner.db, "0004_audit_idempotency");
  });

  afterAll(() => stopTestDatabase(upgraded));

  it("loses the app user's audit updates on the next migrate and keeps its entries", async () => {
    const earlier = await insertAuditEntry(upgraded.app.db);
    await sql`update audit_entry set action = action`.execute(upgraded.app.db);

    await migrateToLatest(upgraded.owner.url);

    for (const [, statement] of auditRewrites) {
      expect(await failureOf(statement.execute(upgraded.app.db))).toMatchObject(refused);
    }
    expect(await auditActions(upgraded.app.db, earlier)).toEqual(["created"]);
    const later = await insertAuditEntry(upgraded.app.db);
    expect(await auditActions(upgraded.app.db, later)).toEqual(["created"]);
  });
});
