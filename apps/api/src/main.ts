import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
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

async function stop(app: FastifyInstance, config: Config): Promise<number> {
  const closed = await closeServer(app);
  const outcome = await shutdownWithin(telemetry, config.telemetryShutdownTimeoutMs);
  if (outcome !== "stopped") {
    app.log.warn({ outcome }, "telemetry shutdown incomplete, last spans may be lost");
  }
  return closed ? 0 : 1;
}

function stopOn(signal: NodeJS.Signals, app: FastifyInstance, config: Config): void {
  process.once(signal, () => {
    void stop(app, config).then((code) => process.exit(code));
  });
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const app = await buildApp({
    config,
    db: null,
    clock: systemClock,
    random: Math.random,
    staffDirectory: { find: () => Promise.resolve(null) },
  });
  stopOn("SIGTERM", app, config);
  stopOn("SIGINT", app, config);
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
