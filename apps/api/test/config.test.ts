import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const base = {
  NODE_ENV: "development",
  DATABASE_URL: "postgres://app@localhost/app",
  MIGRATION_DATABASE_URL: "postgres://migrator@localhost/app",
  REQUEST_HASH_SECRET: "s3cret",
};

describe("loadConfig", () => {
  it("stand-in auth refused in production", () => {
    expect(() =>
      loadConfig({ ...base, NODE_ENV: "production", DEV_STAND_IN_AUTH: "true" }),
    ).toThrow(ConfigError);
  });

  it("applies defaults", () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({
      port: 3000,
      metricsPort: 9464,
      devStandInAuth: false,
      serverTiming: false,
      bookingDeadlineMs: 5000,
      lockWaitMs: 2000,
      candidateCap: 24,
      dbPoolMax: 20,
      dbConnectTimeoutMs: 2000,
      telemetryShutdownTimeoutMs: 2000,
    });
  });

  it("requires the request hash secret", () => {
    expect(() => loadConfig({ ...base, REQUEST_HASH_SECRET: undefined })).toThrow(ConfigError);
  });
});
