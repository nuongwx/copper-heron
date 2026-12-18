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

export function createPool(url: string, opts: PoolOptions): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    options: SESSION_IN_UTC,
    max: opts.max,
    connectionTimeoutMillis: opts.connectionTimeoutMillis,
    types: rawDateTypes(),
  });
}

export function parseDbInstant(s: string): Temporal.Instant {
  return Temporal.Instant.from(s);
}
