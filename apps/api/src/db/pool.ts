import pg from "pg";

const DATE_OID = 1082;
const TIMESTAMP_OID = 1114;
const TIMESTAMPTZ_OID = 1184;
const TIMESTAMP_ARRAY_OID = 1115;
const DATE_ARRAY_OID = 1182;
const TIMESTAMPTZ_ARRAY_OID = 1185;

const RAW_TEXT_OIDS = [
  DATE_OID,
  TIMESTAMP_OID,
  TIMESTAMPTZ_OID,
  TIMESTAMP_ARRAY_OID,
  DATE_ARRAY_OID,
  TIMESTAMPTZ_ARRAY_OID,
];

const SESSION_IN_UTC = "-c TimeZone=UTC";

export interface PoolOptions {
  max: number;
  connectionTimeoutMillis: number;
}

function rawDateTypes(): pg.TypeOverrides {
  const types = new pg.TypeOverrides();
  const raw = (value: string): string => value;
  for (const oid of RAW_TEXT_OIDS) {
    types.setTypeParser(oid, raw);
  }
  return types;
}

const SESSION_ENDING_SEVERITIES: ReadonlySet<unknown> = new Set(["FATAL", "PANIC"]);

function endsSession(err: unknown): err is pg.DatabaseError {
  return err instanceof pg.DatabaseError && SESSION_ENDING_SEVERITIES.has(err.severity);
}

export function surviveLostConnections(pool: pg.Pool): pg.Pool {
  const inUse = new WeakSet<pg.PoolClient>();
  const lost = new WeakSet<pg.PoolClient>();
  const reportLossInUse = (client: pg.PoolClient, err: Error): void => {
    if (!inUse.has(client) || lost.has(client)) return;
    lost.add(client);
    pool.emit("error", err, client);
  };
  pool.on("connect", (client) => {
    client.on("error", (err) => {
      reportLossInUse(client, err);
    });
    client.connection.on("errorMessage", (err: unknown) => {
      if (endsSession(err)) reportLossInUse(client, err);
    });
  });
  pool.on("acquire", (client) => {
    inUse.add(client);
  });
  pool.on("release", (err, client) => {
    if (endsSession(err)) reportLossInUse(client, err);
    inUse.delete(client);
    if (lost.has(client)) void client.end();
  });
  pool.on("error", () => undefined);
  return pool;
}

export function createPool(url: string, opts: PoolOptions): pg.Pool {
  return surviveLostConnections(
    new pg.Pool({
      connectionString: url,
      options: SESSION_IN_UTC,
      max: opts.max,
      connectionTimeoutMillis: opts.connectionTimeoutMillis,
      types: rawDateTypes(),
    }),
  );
}

export function parseDbInstant(s: string): Temporal.Instant {
  return Temporal.Instant.from(s);
}
