import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { migrationsDirectory, newestMigrationName } from "../../src/routes/health.js";

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((f) => rm(f, { recursive: true, force: true })));
});

async function folderWith(files: string[]): Promise<URL> {
  const folder = await mkdtemp(join(tmpdir(), "migrations-"));
  folders.push(folder);
  await Promise.all(files.map((f) => writeFile(join(folder, f), "")));
  return pathToFileURL(`${folder}/`);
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
});
