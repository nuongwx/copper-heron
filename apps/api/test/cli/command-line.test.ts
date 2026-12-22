import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateToLatest } from "../../src/db/migrate.js";
import { seed } from "../../src/seed/seed.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;

const apiFolder = fileURLToPath(new URL("../../", import.meta.url));
const MARKER = "ann.private@example.com";
const CLI_TIMEOUT_MS = 30_000;

interface CliRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runCli(script: string, env: Record<string, string | undefined>): Promise<CliRun> {
  const inherited = { ...process.env };
  delete inherited.ALLOW_DB_RESET;
  delete inherited.NODE_ENV;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script], {
      cwd: apiFolder,
      env: { ...inherited, MIGRATION_DATABASE_URL: t.owner.url, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });
  });
}

function raiseLeakyError(): string {
  return `
    begin
      raise exception 'duplicate key value violates unique constraint "leaky_constraint"'
        using errcode = '23505',
          detail = 'Key (email_normalised)=(${MARKER}) already exists.',
          constraint = 'leaky_constraint',
          table = 'leaky_table';
    end
  `;
}

function expectSafeFailure(run: CliRun): void {
  expect(run.exitCode).toBe(1);
  expect(run.stderr).not.toContain(MARKER);
  expect(run.stderr).toContain("23505");
  expect(run.stderr).toContain("leaky_constraint");
  expect(run.stderr).toContain("leaky_table");
}

async function dealershipCount(): Promise<number> {
  const { rows } = await sql<{ n: string }>`select count(*) as n from dealership`.execute(
    t.owner.db,
  );
  return Number(rows[0]?.n);
}

beforeAll(async () => {
  t = await startTestDatabase({ migrated: false });
  await sql
    .raw(
      `create function leak_on_ddl() returns event_trigger language plpgsql as $$ ${raiseLeakyError()} $$`,
    )
    .execute(t.owner.db);
  await sql
    .raw(
      `create function leak_on_write() returns trigger language plpgsql as $$ ${raiseLeakyError()} $$`,
    )
    .execute(t.owner.db);
});

afterAll(() => stopTestDatabase(t));

describe("command-line failures", () => {
  it(
    "migrate prints a database error as its code, constraint and table only",
    async () => {
      await sql`create event trigger leak_on_ddl on ddl_command_start execute function leak_on_ddl()`.execute(
        t.owner.db,
      );
      try {
        expectSafeFailure(await runCli("src/db/migrate.ts", {}));
      } finally {
        await sql`drop event trigger leak_on_ddl`.execute(t.owner.db);
        await migrateToLatest(t.owner.url);
      }
    },
    CLI_TIMEOUT_MS,
  );

  it(
    "seed prints a database error as its code, constraint and table only",
    async () => {
      await sql`create trigger leak_on_insert before insert on dealer_group for each statement execute function leak_on_write()`.execute(
        t.owner.db,
      );
      try {
        expectSafeFailure(await runCli("src/seed/run.ts", {}));
      } finally {
        await sql`drop trigger leak_on_insert on dealer_group`.execute(t.owner.db);
      }
      expect(await dealershipCount()).toBe(0);
    },
    CLI_TIMEOUT_MS,
  );

  it(
    "reset prints a database error as its code, constraint and table only",
    async () => {
      await seed(t.owner.db, Temporal.Instant.from("2026-12-16T10:00:00Z"));
      await sql`create trigger leak_on_truncate before truncate on dealer_group for each statement execute function leak_on_write()`.execute(
        t.owner.db,
      );
      try {
        expectSafeFailure(
          await runCli("src/seed/reset.ts", { ALLOW_DB_RESET: "true", NODE_ENV: "development" }),
        );
      } finally {
        await sql`drop trigger leak_on_truncate on dealer_group`.execute(t.owner.db);
      }
      expect(await dealershipCount()).toBe(3);
    },
    CLI_TIMEOUT_MS,
  );
});

describe("a connection Postgres ends under a command", () => {
  function expectReportedLoss(run: CliRun): void {
    expect(run.exitCode).toBe(1);
    const report: unknown = JSON.parse(run.stderr);
    expect(report).toBeTypeOf("object");
    expect(run.stderr).not.toContain("node:events");
  }

  beforeAll(async () => {
    await sql
      .raw(
        `create function end_session_on_ddl() returns event_trigger language plpgsql as $$ begin perform pg_terminate_backend(pg_backend_pid()); end $$`,
      )
      .execute(t.owner.db);
    await sql
      .raw(
        `create function end_session_on_write() returns trigger language plpgsql as $$ begin perform pg_terminate_backend(pg_backend_pid()); return null; end $$`,
      )
      .execute(t.owner.db);
  });

  it(
    "migrate reports it as one safe line",
    async () => {
      await sql`create event trigger end_session on ddl_command_start when tag in ('REVOKE') execute function end_session_on_ddl()`.execute(
        t.owner.db,
      );
      try {
        expectReportedLoss(await runCli("src/db/migrate.ts", {}));
      } finally {
        await sql`drop event trigger end_session`.execute(t.owner.db);
      }
    },
    CLI_TIMEOUT_MS,
  );

  it.each([
    ["seed", "insert", "src/seed/run.ts"],
    ["reset", "truncate", "src/seed/reset.ts"],
  ])(
    "%s reports it as one safe line",
    async (_command, write, script) => {
      await sql`create trigger end_session before ${sql.raw(write)} on dealer_group for each statement execute function end_session_on_write()`.execute(
        t.owner.db,
      );
      try {
        expectReportedLoss(
          await runCli(script, { ALLOW_DB_RESET: "true", NODE_ENV: "development" }),
        );
      } finally {
        await sql`drop trigger end_session on dealer_group`.execute(t.owner.db);
      }
    },
    CLI_TIMEOUT_MS,
  );
});

describe("command-line database setting", () => {
  for (const script of ["src/db/migrate.ts", "src/seed/run.ts", "src/seed/reset.ts"]) {
    it(
      `${script} refuses to run without MIGRATION_DATABASE_URL`,
      async () => {
        const run = await runCli(script, {
          MIGRATION_DATABASE_URL: undefined,
          ALLOW_DB_RESET: "true",
          NODE_ENV: "development",
        });
        expect(run).toMatchObject({
          exitCode: 1,
          stdout: "",
          stderr: "MIGRATION_DATABASE_URL is required\n",
        });
      },
      CLI_TIMEOUT_MS,
    );
  }
});

describe("db:reset opt-in", () => {
  it(
    "refuses without ALLOW_DB_RESET and leaves every row",
    async () => {
      await seed(t.owner.db, Temporal.Instant.from("2026-12-16T10:00:00Z"));
      const environments: Record<string, string>[] = [
        { NODE_ENV: "development" },
        { NODE_ENV: "test" },
        {},
      ];
      for (const env of environments) {
        const run = await runCli("src/seed/reset.ts", env);
        expect(run.exitCode, JSON.stringify(env)).toBe(1);
        expect(run.stderr).toContain("ALLOW_DB_RESET=true");
        expect(await dealershipCount()).toBe(3);
      }
      const notTrue = await runCli("src/seed/reset.ts", { ALLOW_DB_RESET: "1" });
      expect(notTrue.exitCode).toBe(1);
      expect(await dealershipCount()).toBe(3);
    },
    CLI_TIMEOUT_MS,
  );

  it(
    "refuses under NODE_ENV=production even with ALLOW_DB_RESET",
    async () => {
      await seed(t.owner.db, Temporal.Instant.from("2026-12-16T10:00:00Z"));
      const run = await runCli("src/seed/reset.ts", {
        ALLOW_DB_RESET: "true",
        NODE_ENV: "production",
      });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("NODE_ENV=production");
      expect(await dealershipCount()).toBe(3);
    },
    CLI_TIMEOUT_MS,
  );

  it(
    "empties the tables with ALLOW_DB_RESET=true",
    async () => {
      await seed(t.owner.db, Temporal.Instant.from("2026-12-16T10:00:00Z"));
      const run = await runCli("src/seed/reset.ts", { ALLOW_DB_RESET: "true" });
      expect(run).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await dealershipCount()).toBe(0);
    },
    CLI_TIMEOUT_MS,
  );
});
