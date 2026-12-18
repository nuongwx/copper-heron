import pg from "pg";

const DATE_OID = 1082;
const TIMESTAMP_OID = 1114;
const TIMESTAMPTZ_OID = 1184;

export interface PoolOptions {
  max: number;
  connectionTimeoutMillis: number;
}

function rawDateTypes(): pg.TypeOverrides {
  const types = new pg.TypeOverrides();
  const raw = (value: string): string => value;
  for (const oid of [DATE_OID, TIMESTAMP_OID, TIMESTAMPTZ_OID]) {
    types.setTypeParser(oid, raw);
  }
  return types;
}

export function createPool(url: string, opts: PoolOptions): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: opts.max,
    connectionTimeoutMillis: opts.connectionTimeoutMillis,
    types: rawDateTypes(),
  });
}

export function parseDbInstant(s: string): Temporal.Instant {
  return Temporal.Instant.from(s);
}
