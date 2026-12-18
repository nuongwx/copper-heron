import { ConfigError, loadConfig } from "../config.js";
import { startTelemetry, type Telemetry } from "./start.js";

function startFromEnvironment(): Telemetry {
  try {
    return startTelemetry(loadConfig(process.env));
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

export const telemetry = startFromEnvironment();
