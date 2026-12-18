import { createDb } from "../db/kysely.js";
import { createPool } from "../db/pool.js";
import { systemClock } from "../time/clock.js";
import { seed } from "./seed.js";

async function runFromCommandLine(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    process.stderr.write("MIGRATION_DATABASE_URL is required\n");
    process.exitCode = 1;
    return;
  }
  const db = createDb(createPool(url, { max: 1, connectionTimeoutMillis: 5000 }));
  try {
    await seed(db, systemClock.now());
    process.stdout.write("seed applied\n");
  } finally {
    await db.destroy();
  }
}

if (import.meta.main) {
  runFromCommandLine().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
