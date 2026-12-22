export interface Sample {
  endpoint: string;
  status: number;
  ms: number;
  err: string | null;
}

export interface SummaryRow {
  endpoint: string;
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  over500: number;
  over5000: number;
  s5xx: number;
  s503: number;
  netErr: number;
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const nearestRank = Math.min(sorted.length, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.max(0, nearestRank - 1)];
}

export function toOneDecimal(value: number): number {
  return Number(value.toFixed(1));
}

function summariseGroup(endpoint: string, samples: Sample[]): SummaryRow {
  const ms = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  const count = (predicate: (sample: Sample) => boolean) => samples.filter(predicate).length;
  return {
    endpoint,
    n: samples.length,
    p50: toOneDecimal(percentile(ms, 50)),
    p95: toOneDecimal(percentile(ms, 95)),
    p99: toOneDecimal(percentile(ms, 99)),
    max: toOneDecimal(percentile(ms, 100)),
    over500: count((sample) => sample.ms > 500),
    over5000: count((sample) => sample.ms > 5000),
    s5xx: count((sample) => sample.status >= 500),
    s503: count((sample) => sample.status === 503),
    netErr: count((sample) => sample.err !== null),
  };
}

export function summarise(samples: Sample[]): SummaryRow[] {
  const byEndpoint = Map.groupBy(samples, (sample) => sample.endpoint);
  return [...byEndpoint, ["ALL", samples] as const].map(([endpoint, group]) =>
    summariseGroup(endpoint, group),
  );
}
