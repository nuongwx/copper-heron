import { buildApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { systemClock } from "./time/clock.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const app = await buildApp({
    config,
    db: null,
    clock: systemClock,
    random: Math.random,
    staffDirectory: { find: () => Promise.resolve(null) },
  });
  await app.listen({ port: config.port, host: "0.0.0.0" });
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) {
    process.stderr.write(`${err.message}\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
