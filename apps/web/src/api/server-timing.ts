export interface TimingMetric {
  name: string;
  durMs: number;
}

const DURATION_PARAMETER = "dur";

function unquoted(value: string): string {
  return value.startsWith('"') && value.endsWith('"') && value.length >= 2
    ? value.slice(1, -1)
    : value;
}

function durationOf(parameters: string[]): number {
  for (const parameter of parameters) {
    const separator = parameter.indexOf("=");
    if (separator === -1) continue;
    const key = parameter.slice(0, separator).trim().toLowerCase();
    if (key !== DURATION_PARAMETER) continue;
    const duration = Number(unquoted(parameter.slice(separator + 1).trim()));
    return Number.isFinite(duration) ? duration : 0;
  }
  return 0;
}

function metricOf(entry: string): TimingMetric | null {
  const [rawName, ...parameters] = entry.split(";");
  const name = rawName.trim();
  if (name === "") return null;
  return { name, durMs: durationOf(parameters) };
}

export function parseServerTiming(header: string | null): TimingMetric[] {
  if (header === null) return [];
  return header
    .split(",")
    .map(metricOf)
    .filter((metric) => metric !== null);
}
