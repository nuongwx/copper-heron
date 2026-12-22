import { promises as fs } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FileMigrationProvider } from "kysely/migration";
import { afterEach, describe, expect, it } from "vitest";
import { migrationsDirectory, newestMigrationName } from "../../src/routes/health.js";

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((f) => rm(f, { recursive: true, force: true })));
});

async function folderWith(files: string[], content = ""): Promise<URL> {
  const folder = await mkdtemp(join(tmpdir(), "migrations-"));
  folders.push(folder);
  await Promise.all(files.map((f) => writeFile(join(folder, f), content)));
  return pathToFileURL(`${folder}/`);
}

async function namesKyselyRecords(folder: URL): Promise<string[]> {
  const provider = new FileMigrationProvider({ fs, path, migrationFolder: fileURLToPath(folder) });
  return Object.keys(await provider.getMigrations()).sort();
}

describe("migration names for /ready", () => {
  it("counts only compiled or source modules", async () => {
    const folder = await folderWith(["0001_a.js", "0001_a.d.ts", "0001_a.js.map", "0002_b.js"]);
    expect(await newestMigrationName(folder)).toBe("0002_b");
  });

  it("ignores a declaration file with no module beside it", async () => {
    const folder = await folderWith(["0001_a.ts", "0002_b.ts", "0003_c.d.ts", "0003_c.js.map"]);
    expect(await newestMigrationName(folder)).toBe("0002_b");
  });

  it("an empty folder has no newest migration", async () => {
    const folder = await folderWith([]);
    expect(await newestMigrationName(folder)).toBeNull();
  });

  it("reads the migrations folder beside the running module", () => {
    const routesFolder = fileURLToPath(new URL("../../src/routes/", import.meta.url));
    expect(fileURLToPath(migrationsDirectory)).toBe(join(routesFolder, "../db/migrations/"));
  });

  it("kysely records the source migrations under the names /ready expects", async () => {
    const names = await namesKyselyRecords(migrationsDirectory);
    expect(names).toEqual([
      "0001_reference",
      "0002_people_vehicles",
      "0003_appointments",
      "0004_audit_idempotency",
      "0005_blocked_time_day_index",
    ]);
    expect(await newestMigrationName(migrationsDirectory)).toBe(names.at(-1));
  });

  it("kysely records the build output layout under the same names", async () => {
    const sourceNames = await namesKyselyRecords(migrationsDirectory);
    const built = sourceNames.flatMap((n) => [`${n}.js`, `${n}.d.ts`, `${n}.js.map`]);
    const folder = await folderWith(built, "export async function up() {}\n");
    expect(await namesKyselyRecords(folder)).toEqual(sourceNames);
    expect(await newestMigrationName(folder)).toBe(sourceNames.at(-1));
  });
});
