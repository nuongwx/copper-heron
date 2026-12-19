import { z } from "zod";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const STAND_IN_AUTH_ENVIRONMENTS: ReadonlySet<string> = new Set(["development", "test"]);

const EnvSchema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  METRICS_PORT: z.coerce.number().int().positive().default(9464),
  DATABASE_URL: z.string().min(1),
  MIGRATION_DATABASE_URL: z.string().min(1),
  DEV_STAND_IN_AUTH: flag,
  SERVER_TIMING: flag,
  BOOKING_DEADLINE_MS: z.coerce.number().int().positive().default(5000),
  LOCK_WAIT_MS: z.coerce.number().int().positive().default(2000),
  CANDIDATE_CAP: z.coerce.number().int().positive().default(24),
  DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
  TELEMETRY_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
  REQUEST_HASH_SECRET: z.string().min(1),
  LOG_LEVEL: z.string().default("info"),
});

export interface Config {
  nodeEnv: string;
  port: number;
  metricsPort: number;
  databaseUrl: string;
  migrationDatabaseUrl: string;
  devStandInAuth: boolean;
  serverTiming: boolean;
  bookingDeadlineMs: number;
  lockWaitMs: number;
  candidateCap: number;
  dbPoolMax: number;
  dbConnectTimeoutMs: number;
  telemetryShutdownTimeoutMs: number;
  requestHashSecret: string;
  logLevel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join("."));
    throw new ConfigError(`Invalid environment: ${names.join(", ")}`);
  }
  const e = parsed.data;
  if (e.DEV_STAND_IN_AUTH && !STAND_IN_AUTH_ENVIRONMENTS.has(e.NODE_ENV)) {
    throw new ConfigError("DEV_STAND_IN_AUTH is only allowed when NODE_ENV is development or test");
  }
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    metricsPort: e.METRICS_PORT,
    databaseUrl: e.DATABASE_URL,
    migrationDatabaseUrl: e.MIGRATION_DATABASE_URL,
    devStandInAuth: e.DEV_STAND_IN_AUTH,
    serverTiming: e.SERVER_TIMING,
    bookingDeadlineMs: e.BOOKING_DEADLINE_MS,
    lockWaitMs: e.LOCK_WAIT_MS,
    candidateCap: e.CANDIDATE_CAP,
    dbPoolMax: e.DB_POOL_MAX,
    dbConnectTimeoutMs: e.DB_CONNECT_TIMEOUT_MS,
    telemetryShutdownTimeoutMs: e.TELEMETRY_SHUTDOWN_TIMEOUT_MS,
    requestHashSecret: e.REQUEST_HASH_SECRET,
    logLevel: e.LOG_LEVEL,
  };
}
