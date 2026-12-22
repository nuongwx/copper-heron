import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { CreateAppointmentRequest } from "@app/contract";
import { z } from "zod";
import { runCommandLine } from "../src/command-line.js";
import { fieldOf } from "../src/error-fields.js";
import {
  DISTRICT_7_ID,
  HILLTOP_ID,
  LINH_ID,
  RILEY_ID,
  RIVERSIDE_ID,
  SAM_ID,
  SEED_IDS,
} from "../src/seed/fixtures.js";
import { readLoadOptions, UsageError, type LoadOptions } from "./load-options.js";
import { summarise, toOneDecimal, type Sample } from "./load-summary.js";
import { weekdaysAfter } from "./race-days.js";

interface StaffLogin {
  id: string;
  dealershipIds: readonly string[];
}

interface OfferedDealership {
  serviceTypeIds: readonly string[];
  phonePrefix: string;
}

interface DaySlot {
  dealershipId: string;
  serviceTypeId: string;
  date: string;
}

interface Target {
  dealershipId: string;
  serviceTypeId: string;
  localStart: string;
}

interface Call {
  endpoint: string;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  idempotencyKey?: string;
}

interface Answer {
  status: number;
  json: unknown;
}

interface SeenAvailability extends DaySlot {
  localTimes: string[];
}

interface SentBooking {
  key: string;
  body: CreateAppointmentRequest;
}

interface Run {
  options: LoadOptions;
  days: string[];
  stopAt: number;
  samples: Sample[];
  statusCounts: Map<string, number>;
  bookingsBuilt: number;
  recentPlates: string[];
}

interface Client {
  index: number;
  staff: StaffLogin;
  base: string;
  seen: SeenAvailability[];
  bookedIds: string[];
  sent: SentBooking[];
}

const { oil, inspection, alignment } = SEED_IDS.serviceTypes;

const riley: StaffLogin = { id: RILEY_ID, dealershipIds: [RIVERSIDE_ID, HILLTOP_ID] };
const sam: StaffLogin = { id: SAM_ID, dealershipIds: [RIVERSIDE_ID] };
const linh: StaffLogin = { id: LINH_ID, dealershipIds: [DISTRICT_7_ID] };
const roster = [riley, riley, riley, riley, sam, sam, sam, linh, linh, linh];

const offered = new Map<string, OfferedDealership>([
  [RIVERSIDE_ID, { serviceTypeIds: [oil, inspection, alignment], phonePrefix: "07911 12" }],
  [HILLTOP_ID, { serviceTypeIds: [oil, inspection], phonePrefix: "07911 13" }],
  [DISTRICT_7_ID, { serviceTypeIds: [oil, inspection], phonePrefix: "0912 34" }],
]);

const DAY_WINDOW_ZONE = "Europe/London";
const CALENDAR_DAYS_HOLDING_TEN_WEEKDAYS = 14;

const AVAILABILITY_BELOW = 0.35;
const DAY_BOARD_BELOW = 0.55;
const BOOK_BELOW = 0.85;
const REPLAY_SHARE = 0.05;
const SEEN_START_SHARE = 0.7;
const VEHICLE_REUSE_SHARE = 0.1;
const PHONE_SHARE = 0.3;

const SEEN_KEPT = 5;
const SENT_KEPT = 20;
const PLATES_KEPT = 200;

const FIRST_GUESSED_MINUTE = 8 * 60;
const GUESSED_STARTS = 32;
const GUESSED_STEP_MINUTES = 15;

const Starts = z.object({ starts: z.array(z.object({ localTime: z.string() })) });
const Created = z.object({ id: z.string() });
const Refusal = z.object({ code: z.string(), reason: z.string().optional() });

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function keepLast<T>(items: T[], item: T, limit: number): void {
  items.push(item);
  if (items.length > limit) items.shift();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dealershipOffer(dealershipId: string): OfferedDealership {
  const offer = offered.get(dealershipId);
  if (offer === undefined) throw new Error(`No seeded dealership ${dealershipId}`);
  return offer;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function describeNetworkFailure(err: unknown): string {
  return String(fieldOf(fieldOf(err, "cause"), "code") ?? fieldOf(err, "message") ?? err);
}

function outcomeLabel(status: number, json: unknown, err: string | null): string {
  if (err !== null && status === 0) return err;
  const refusal = status >= 400 ? Refusal.safeParse(json).data : undefined;
  if (refusal === undefined) return String(status);
  const reason = refusal.reason === undefined ? "" : `/${refusal.reason}`;
  return `${String(status)} ${refusal.code}${reason}`;
}

async function send(run: Run, client: Client, call: Call): Promise<Answer> {
  const started = performance.now();
  let status = 0;
  let json: unknown = null;
  let err: string | null = null;
  try {
    const response = await fetch(client.base + call.path, {
      method: call.method,
      headers: {
        "x-dev-staff-id": client.staff.id,
        ...(call.body === undefined ? {} : { "content-type": "application/json" }),
        ...(call.idempotencyKey === undefined ? {} : { "idempotency-key": call.idempotencyKey }),
      },
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
    });
    status = response.status;
    json = parseJson(await response.text());
  } catch (failure) {
    err = describeNetworkFailure(failure);
  }
  run.samples.push({ endpoint: call.endpoint, status, ms: performance.now() - started, err });
  const label = `${call.endpoint} ${outcomeLabel(status, json, err)}`;
  run.statusCounts.set(label, (run.statusCounts.get(label) ?? 0) + 1);
  return { status, json };
}

function sendBooking(
  run: Run,
  client: Client,
  endpoint: string,
  booking: SentBooking,
): Promise<Answer> {
  return send(run, client, {
    endpoint,
    method: "POST",
    path: "/api/appointments",
    body: booking.body,
    idempotencyKey: booking.key,
  });
}

function guessedTarget({ dealershipId, serviceTypeId, date }: DaySlot): Target {
  const minutes =
    FIRST_GUESSED_MINUTE + GUESSED_STEP_MINUTES * Math.floor(Math.random() * GUESSED_STARTS);
  const hour = String(Math.floor(minutes / 60)).padStart(2, "0");
  const minute = String(minutes % 60).padStart(2, "0");
  return { dealershipId, serviceTypeId, localStart: `${date}T${hour}:${minute}` };
}

function seenTarget(client: Client): Target | null {
  if (client.seen.length === 0 || Math.random() >= SEEN_START_SHARE) return null;
  const { dealershipId, serviceTypeId, date, localTimes } = pick(client.seen);
  return { dealershipId, serviceTypeId, localStart: `${date}T${pick(localTimes)}` };
}

function plateFor(run: Run, client: Client, serial: number): string {
  if (run.recentPlates.length > 0 && Math.random() < VEHICLE_REUSE_SHARE) {
    return pick(run.recentPlates);
  }
  const plate = `LD${String(client.index)}X${String(serial)}`;
  keepLast(run.recentPlates, plate, PLATES_KEPT);
  return plate;
}

function contactFor(
  client: Client,
  dealershipId: string,
  serial: number,
): CreateAppointmentRequest["contact"] {
  const name = `Load ${String(serial)}`;
  if (Math.random() < PHONE_SHARE) {
    const lastDigits = String(serial % 10_000).padStart(4, "0");
    return { name, phone: dealershipOffer(dealershipId).phonePrefix + lastDigits };
  }
  return { name, email: `load-${String(client.index)}-${String(serial)}@example.test` };
}

async function readAvailability(run: Run, client: Client, slot: DaySlot): Promise<void> {
  const { dealershipId, serviceTypeId, date } = slot;
  const answer = await send(run, client, {
    endpoint: "availability",
    method: "GET",
    path: `/api/dealerships/${dealershipId}/availability?serviceTypeId=${serviceTypeId}&date=${date}`,
  });
  if (answer.status !== 200) return;
  const localTimes = Starts.parse(answer.json).starts.map((start) => start.localTime);
  if (localTimes.length > 0) keepLast(client.seen, { ...slot, localTimes }, SEEN_KEPT);
}

async function bookOrReplay(run: Run, client: Client, slot: DaySlot): Promise<void> {
  if (Math.random() < REPLAY_SHARE && client.sent.length > 0) {
    await sendBooking(run, client, "book-replay", pick(client.sent));
    return;
  }
  run.bookingsBuilt += 1;
  const serial = run.bookingsBuilt;
  const seen = seenTarget(client);
  const target = seen ?? guessedTarget(slot);
  const plate = plateFor(run, client, serial);
  const body: CreateAppointmentRequest = {
    ...target,
    vehicle: { identifiers: [{ type: "plate", value: plate }] },
    contact: contactFor(client, target.dealershipId, serial),
    ...(seen === null ? { alternatives: { count: 3, withinDays: 3 } } : {}),
  };
  const booking: SentBooking = { key: randomUUID(), body };
  const answer = await sendBooking(run, client, seen === null ? "book-alts" : "book", booking);
  keepLast(client.sent, booking, SENT_KEPT);
  if (answer.status === 201) client.bookedIds.push(Created.parse(answer.json).id);
}

async function cancelOne(run: Run, client: Client): Promise<void> {
  const [id] = client.bookedIds.splice(Math.floor(Math.random() * client.bookedIds.length), 1);
  await send(run, client, {
    endpoint: "cancel",
    method: "POST",
    path: `/api/appointments/${id}/cancel`,
    body: { reason: "load test" },
  });
}

async function readDayBoard(run: Run, client: Client, slot: DaySlot): Promise<void> {
  await send(run, client, {
    endpoint: "dayboard",
    method: "GET",
    path: `/api/appointments?dealershipId=${slot.dealershipId}&date=${slot.date}`,
  });
}

async function think({ thinkMin, thinkMax }: LoadOptions): Promise<void> {
  if (thinkMax > 0) await sleep(thinkMin + Math.random() * (thinkMax - thinkMin));
}

async function runClient(run: Run, index: number): Promise<void> {
  const client: Client = {
    index,
    staff: roster[index % roster.length],
    base: run.options.bases[index % run.options.bases.length],
    seen: [],
    bookedIds: [],
    sent: [],
  };
  while (performance.now() < run.stopAt) {
    const action = Math.random();
    const dealershipId = pick(client.staff.dealershipIds);
    const serviceTypeId = pick(dealershipOffer(dealershipId).serviceTypeIds);
    const slot: DaySlot = { dealershipId, serviceTypeId, date: pick(run.days) };
    if (action < AVAILABILITY_BELOW) await readAvailability(run, client, slot);
    else if (action < DAY_BOARD_BELOW) await readDayBoard(run, client, slot);
    else if (action < BOOK_BELOW) await bookOrReplay(run, client, slot);
    else if (client.bookedIds.length > 0) await cancelOne(run, client);
    else continue;
    await think(run.options);
  }
}

async function runLoad(options: LoadOptions): Promise<void> {
  const today = Temporal.Now.plainDateISO(DAY_WINDOW_ZONE);
  const started = performance.now();
  const run: Run = {
    options,
    days: weekdaysAfter(today, CALENDAR_DAYS_HOLDING_TEN_WEEKDAYS).map((day) => day.toString()),
    stopAt: started + options.seconds * 1000,
    samples: [],
    statusCounts: new Map(),
    bookingsBuilt: 0,
    recentPlates: [],
  };
  await Promise.all(Array.from({ length: options.clients }, (_, index) => runClient(run, index)));
  const elapsed = (performance.now() - started) / 1000;

  const total = run.samples.length;
  const seconds = elapsed.toFixed(1);
  const rps = toOneDecimal(total / elapsed);
  const rows = summarise(run.samples);
  const statusCounts = Object.fromEntries(run.statusCounts);
  console.table(rows);
  console.log(JSON.stringify(statusCounts, null, 1));
  console.log(`total ${String(total)} in ${seconds} s = ${String(rps)} req/s`);
  if (options.out === "") return;
  const { label, bases, clients, thinkMin, thinkMax } = options;
  const think = [thinkMin, thinkMax];
  const summary = { label, bases, clients, seconds, think, total, rps, rows, statusCounts };
  await writeFile(options.out, JSON.stringify(summary, null, 1));
}

async function main(): Promise<void> {
  try {
    await runLoad(readLoadOptions(process.argv.slice(2)));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}

runCommandLine(main);
