import { parseArgs } from "node:util";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface LoadOptions {
  bases: string[];
  clients: number;
  seconds: number;
  thinkMin: number;
  thinkMax: number;
  out: string;
  label: string;
}

const MISSING_BASES =
  "--bases is required: it names the API to load and has no default, because a run writes thousands of bookings there. Example: --bases http://127.0.0.1:3101";

function isHttpAddress(value: string): boolean {
  return /^https?:$/.test(URL.parse(value)?.protocol ?? "");
}

function readBases(value: string | undefined): string[] {
  if (value === undefined || value === "") throw new UsageError(MISSING_BASES);
  const bases = value.split(",");
  if (!bases.every(isHttpAddress)) {
    throw new UsageError(`--bases must list http addresses separated by commas, got ${value}`);
  }
  return bases;
}

function readNumber(
  name: string,
  value: string,
  rule: string,
  accepts: (n: number) => boolean,
): number {
  const n = Number(value);
  if (!accepts(n)) throw new UsageError(`--${name} must be ${rule}, got ${value}`);
  return n;
}

function isPositiveInteger(n: number): boolean {
  return Number.isInteger(n) && n > 0;
}

function isPositive(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

function isZeroOrMore(n: number): boolean {
  return Number.isFinite(n) && n >= 0;
}

export function readLoadOptions(args: string[]): LoadOptions {
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      bases: { type: "string" },
      clients: { type: "string", default: "10" },
      seconds: { type: "string", default: "120" },
      thinkMin: { type: "string", default: "0" },
      thinkMax: { type: "string", default: "0" },
      out: { type: "string", default: "" },
      label: { type: "string", default: "run" },
    },
  });
  return {
    bases: readBases(values.bases),
    clients: readNumber("clients", values.clients, "a positive integer", isPositiveInteger),
    seconds: readNumber("seconds", values.seconds, "a positive number", isPositive),
    thinkMin: readNumber("thinkMin", values.thinkMin, "zero or more", isZeroOrMore),
    thinkMax: readNumber("thinkMax", values.thinkMax, "zero or more", isZeroOrMore),
    out: values.out,
    label: values.label,
  };
}
