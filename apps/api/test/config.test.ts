import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const base = {
  NODE_ENV: "development",
  DATABASE_URL: "postgres://app@localhost/app",
  REQUEST_HASH_SECRET: "s3cret",
};

describe("loadConfig", () => {
  it.each(["production", "staging", "prod", ""])(
    "stand-in auth refused when NODE_ENV is %j",
    (nodeEnv) => {
      expect(() => loadConfig({ ...base, NODE_ENV: nodeEnv, DEV_STAND_IN_AUTH: "true" })).toThrow(
        ConfigError,
      );
    },
  );

  it.each(["development", "test"])("stand-in auth allowed when NODE_ENV is %j", (nodeEnv) => {
    expect(
      loadConfig({ ...base, NODE_ENV: nodeEnv, DEV_STAND_IN_AUTH: "true" }).devStandInAuth,
    ).toBe(true);
  });

  it("stand-in auth allowed when NODE_ENV is unset because it defaults to development", () => {
    const config = loadConfig({ ...base, NODE_ENV: undefined, DEV_STAND_IN_AUTH: "true" });
    expect(config.nodeEnv).toBe("development");
    expect(config.devStandInAuth).toBe(true);
  });

  it.each(["LISTEN_HOST", "METRICS_LISTEN_HOST"])("refuses an empty %s", (name) => {
    expect(() => loadConfig({ ...base, [name]: "" })).toThrow(ConfigError);
  });

  it("applies defaults", () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({
      listenHost: "127.0.0.1",
      port: 3000,
      metricsListenHost: "127.0.0.1",
      metricsPort: 9464,
      devStandInAuth: false,
      serverTiming: false,
      bookingDeadlineMs: 5000,
      lockWaitMs: 2000,
      readLimitMs: 5000,
      candidateCap: 24,
      dbPoolMax: 20,
      dbConnectTimeoutMs: 2000,
      telemetryShutdownTimeoutMs: 2000,
      webDist: null,
    });
  });

  it("needs no migration database url, which only the database command lines read", () => {
    const config = loadConfig(base);
    expect(config.databaseUrl).toBe("postgres://app@localhost/app");
    expect(Object.keys(config).filter((key) => key.toLowerCase().includes("migration"))).toEqual(
      [],
    );
  });

  it("requires the request hash secret", () => {
    expect(() => loadConfig({ ...base, REQUEST_HASH_SECRET: undefined })).toThrow(ConfigError);
  });
});
