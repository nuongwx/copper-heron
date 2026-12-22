import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApp } from "./app.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { createDb } from "./db/kysely.js";
import { createPool } from "./db/pool.js";
import { createStaffDirectory } from "./staff/staff-directory.js";
import { registerPoolGauges } from "./telemetry/metrics.js";
import { telemetry } from "./telemetry/preload.js";
import { shutdownWithin } from "./telemetry/start.js";
import { systemClock } from "./time/clock.js";

async function closeServer(app: FastifyInstance): Promise<boolean> {
  try {
    await app.close();
    return true;
  } catch (err) {
    app.log.error({ err }, "server close failed");
    return false;
  }
}

async function closePool(app: FastifyInstance, pool: pg.Pool): Promise<boolean> {
  try {
    await pool.end();
    return true;
  } catch (err) {
    app.log.error({ err }, "database pool close failed");
    return false;
  }
}

async function stop(app: FastifyInstance, pool: pg.Pool, config: Config): Promise<number> {
  const closed = await closeServer(app);
  const poolClosed = await closePool(app, pool);
  const outcome = await shutdownWithin(telemetry, config.telemetryShutdownTimeoutMs);
  if (outcome !== "stopped") {
    app.log.warn({ outcome }, "telemetry shutdown incomplete, last spans may be lost");
  }
  return closed && poolClosed ? 0 : 1;
}

function stopOn(signal: NodeJS.Signals, app: FastifyInstance, pool: pg.Pool, config: Config): void {
  process.once(signal, () => {
    void stop(app, pool, config).then((code) => process.exit(code));
  });
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl, {
    max: config.dbPoolMax,
    connectionTimeoutMillis: config.dbConnectTimeoutMs,
  });
  registerPoolGauges(pool);
  const db = createDb(pool);
  const app = await buildApp({
    config,
    db,
    clock: systemClock,
    random: Math.random,
    staffDirectory: createStaffDirectory(db),
  });
  pool.on("error", (err) => {
    app.log.error({ err }, "database connection lost");
  });
  stopOn("SIGTERM", app, pool, config);
  stopOn("SIGINT", app, pool, config);
  await app.listen({ port: config.port, host: config.listenHost });
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    process.stderr.write(`${err.message}\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
