import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildApp } from "../src/app.js";
import { runCommandLine } from "../src/command-line.js";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/kysely.js";
import { createPool } from "../src/db/pool.js";
import { systemClock } from "../src/time/clock.js";

const committedPath = fileURLToPath(new URL("../../../docs/openapi.json", import.meta.url));

const unreachableDatabaseUrl = "postgres://openapi@127.0.0.1:1/openapi";

async function renderOpenApi(): Promise<string> {
  const config = loadConfig({
    DATABASE_URL: unreachableDatabaseUrl,
    REQUEST_HASH_SECRET: "openapi",
    LOG_LEVEL: "silent",
  });
  const pool = createPool(config.databaseUrl, { max: 1, connectionTimeoutMillis: 1 });
  const app = await buildApp({
    config,
    db: createDb(pool),
    clock: systemClock,
    random: Math.random,
    staffDirectory: { find: () => Promise.resolve(null) },
  });
  try {
    await app.ready();
    return `${JSON.stringify(app.swagger(), null, 2)}\n`;
  } finally {
    await app.close();
    await pool.end();
  }
}

async function check(rendered: string): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "openapi-"));
  try {
    const freshPath = join(directory, "openapi.json");
    await writeFile(freshPath, rendered);
    const fresh = await readFile(freshPath, "utf8");
    const committed = await readFile(committedPath, "utf8").catch(() => null);
    if (committed !== fresh) {
      process.stderr.write(
        `${committedPath} differs from the API's OpenAPI document; run pnpm --filter @app/api openapi:write\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${committedPath} matches the API\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { check: { type: "boolean", default: false } } });
  const rendered = await renderOpenApi();
  if (values.check) {
    await check(rendered);
    return;
  }
  await writeFile(committedPath, rendered);
  process.stdout.write(`wrote ${committedPath}\n`);
}

runCommandLine(main);
