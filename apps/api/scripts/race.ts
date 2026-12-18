import { randomBytes, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import {
  Availability,
  Dealership,
  Problem,
  ServiceType,
  SlotUnavailableProblem,
  type CreateAppointmentRequest,
} from "@app/contract";
import pg from "pg";
import { Agent, request, type Dispatcher } from "undici";
import { z } from "zod";
import { runCommandLine } from "../src/command-line.js";
import { LIVE_STATUSES } from "../src/db/schema.js";
import { RILEY_ID } from "../src/seed/fixtures.js";
import { firstDayWithStart, SEARCH_DAYS, weekdaysAfter } from "./race-days.js";

interface Options {
  n: number;
  base: string;
  staff: string;
  service: string;
}

interface Target {
  dealership: Dealership;
  serviceType: ServiceType;
  date: Temporal.PlainDate;
  localTime: string;
  capacity: number;
}

interface Outcome {
  index: number;
  status: number;
  requestId: string;
  label: string;
}

function readOptions(): Options {
  const args = process.argv.slice(2);
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      n: { type: "string", default: "20" },
      base: { type: "string", default: "http://localhost:3000" },
      staff: { type: "string", default: RILEY_ID },
      service: { type: "string", default: "alignment" },
    },
  });
  const n = Number(values.n);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`--n must be a positive integer, got ${values.n}`);
  return { n, base: values.base, staff: values.staff, service: values.service };
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") throw new Error("DATABASE_URL is required");
  return url;
}

class Api {
  constructor(
    private readonly options: Options,
    private readonly dispatcher: Dispatcher,
  ) {}

  async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const response = await request(new URL(path, this.options.base), {
      dispatcher: this.dispatcher,
      headers: { "x-dev-staff-id": this.options.staff },
    });
    const body = await response.body.json();
    if (response.statusCode !== 200) {
      throw new Error(`GET ${path} answered ${String(response.statusCode)}`);
    }
    return schema.parse(body);
  }

  async book(
    body: CreateAppointmentRequest,
  ): Promise<{ status: number; requestId: string; body: unknown }> {
    const response = await request(new URL("/api/appointments", this.options.base), {
      dispatcher: this.dispatcher,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
        "x-dev-staff-id": this.options.staff,
      },
      body: JSON.stringify(body),
    });
    const requestId = response.headers["x-request-id"];
    return {
      status: response.statusCode,
      requestId: typeof requestId === "string" ? requestId : "-",
      body: await response.body.json().catch(() => null),
    };
  }
}

async function findTarget(api: Api, code: string): Promise<Target> {
  const dealerships = await api.get("/api/dealerships", z.array(Dealership));
  for (const dealership of dealerships) {
    const serviceTypes = await api.get(
      `/api/dealerships/${dealership.id}/service-types`,
      z.array(ServiceType),
    );
    const serviceType = serviceTypes.find((candidate) => candidate.code === code);
    if (serviceType === undefined) continue;
    const dates = weekdaysAfter(Temporal.Now.plainDateISO(dealership.timeZone), SEARCH_DAYS);
    const found = await firstDayWithStart(dates, async (date) => {
      const query = new URLSearchParams({ serviceTypeId: serviceType.id, date: date.toString() });
      const availability = await api.get(
        `/api/dealerships/${dealership.id}/availability?${query.toString()}`,
        Availability,
      );
      return availability.starts;
    });
    if (found === null) {
      const from = dates.at(0)?.toString() ?? "-";
      const to = dates.at(-1)?.toString() ?? "-";
      throw new Error(
        `No free ${code} start at ${dealership.name} on any weekday from ${from} to ${to}`,
      );
    }
    const { date, start } = found;
    return { dealership, serviceType, date, localTime: start.localTime, capacity: start.capacity };
  }
  throw new Error(`No dealership of this staff member offers ${code}`);
}

function bookingFor(target: Target, run: string, index: number): CreateAppointmentRequest {
  return {
    dealershipId: target.dealership.id,
    serviceTypeId: target.serviceType.id,
    localStart: `${target.date.toString()}T${target.localTime}`,
    vehicle: { identifiers: [{ type: "plate", value: `RACE-S${run}-${String(index)}` }] },
    contact: {
      name: `Race ${String(index)}`,
      email: `race-s${run.toLowerCase()}-${String(index)}@example.test`,
    },
  };
}

function labelOf(status: number, body: unknown): string {
  if (status === 201) return "created";
  const refused = SlotUnavailableProblem.safeParse(body);
  if (status === 409 && refused.success) return `refused ${refused.data.reason}`;
  if (status === 503) return "busy";
  const problem = Problem.safeParse(body);
  return `other ${String(status)}${problem.success ? ` ${problem.data.code}` : ""}`;
}

function tally(outcomes: Outcome[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const outcome of outcomes) counts.set(outcome.label, (counts.get(outcome.label) ?? 0) + 1);
  return counts;
}

function countWhere(outcomes: Outcome[], predicate: (label: string) => boolean): number {
  return outcomes.filter((outcome) => predicate(outcome.label)).length;
}

function printTable(outcomes: Outcome[]): void {
  const rows: [string, number][] = [
    ["created", countWhere(outcomes, (label) => label === "created")],
    ["refused", countWhere(outcomes, (label) => label.startsWith("refused"))],
    ...[...tally(outcomes)]
      .filter(([label]) => label.startsWith("refused "))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, count]): [string, number] => [`  ${label.slice("refused ".length)}`, count]),
    ["busy", countWhere(outcomes, (label) => label === "busy")],
    ["other", countWhere(outcomes, (label) => label.startsWith("other"))],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, count] of rows) console.log(`${label.padEnd(width)}  ${String(count)}`);
}

async function countOverlaps(url: string): Promise<number> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const result = await client.query<{ n: string }>(
      `select count(*)::text as n
         from appointment a
         join appointment b
           on a.id < b.id
          and tstzrange(a.starts_at, a.ends_at) && tstzrange(b.starts_at, b.ends_at)
          and (a.bay_id = b.bay_id or a.technician_id = b.technician_id or a.vehicle_id = b.vehicle_id)
        where a.status = any($1) and b.status = any($1)`,
      [LIVE_STATUSES],
    );
    return Number(result.rows[0]?.n ?? "0");
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const options = readOptions();
  const url = databaseUrl();
  const agent = new Agent({ connections: options.n });
  try {
    const api = new Api(options, agent);
    const target = await findTarget(api, options.service);
    console.log(
      `${target.dealership.name} ${target.serviceType.name} ${target.date.toString()}T${target.localTime} ${target.dealership.timeZone}`,
    );
    console.log(`capacity ${String(target.capacity)}`);
    const run = randomBytes(4).toString("hex").toUpperCase();
    const responses = await Promise.all(
      Array.from({ length: options.n }, (_, index) => api.book(bookingFor(target, run, index + 1))),
    );
    const outcomes = responses.map((response, index) => ({
      index: index + 1,
      status: response.status,
      requestId: response.requestId,
      label: labelOf(response.status, response.body),
    }));
    console.log(`run S${run}, ${String(options.n)} requests`);
    printTable(outcomes);
    console.log("request ids");
    for (const outcome of outcomes) {
      console.log(
        `  ${String(outcome.index).padStart(2)}  ${String(outcome.status)}  ${outcome.requestId}  ${outcome.label}`,
      );
    }
    const overlaps = await countOverlaps(url);
    console.log(`overlaps ${String(overlaps)}`);
    const created = countWhere(outcomes, (label) => label === "created");
    if (created !== target.capacity || overlaps > 0) process.exitCode = 1;
  } finally {
    await agent.close();
  }
}

runCommandLine(main);
