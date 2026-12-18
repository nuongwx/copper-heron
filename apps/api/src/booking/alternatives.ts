import type { Kysely } from "kysely";
import { parseDbInstant } from "../db/pool.js";
import type { Database } from "../db/schema.js";
import { withSpan } from "../telemetry/spans.js";
import { resolveLocalStart } from "../time/local-time.js";
import { freeStarts, type FreeStart, type Interval } from "./day-model.js";
import { loadDayResources } from "./day-repo.js";
import type { Deadline } from "./deadline.js";

export const ALTERNATIVES_RESERVE_MS = 250;

const LIVE_STATUSES = ["confirmed", "arrived", "completed"] as const;

export interface Alternative {
  localStart: string;
  capacity: number;
}

export interface AlternativeDay {
  date: Temporal.PlainDate;
  starts: FreeStart[];
}

export interface FindAlternativesArgs {
  dealershipId: string;
  serviceTypeId: string;
  requested: Temporal.PlainDateTime;
  count: number;
  withinDays: number;
  now: Temporal.Instant;
  latestDate: Temporal.PlainDate;
  vehicleId: string | null;
  deadline: Deadline;
  onFound?: (found: Alternative[]) => void;
}

interface DatedStart {
  date: Temporal.PlainDate;
  time: Temporal.PlainTime;
  capacity: number;
}

function minuteOfDay(time: Temporal.PlainTime): number {
  return time.hour * 60 + time.minute;
}

function datedStarts(day: AlternativeDay): DatedStart[] {
  return day.starts.map((start) => ({
    date: day.date,
    time: Temporal.PlainTime.from(start.localTime),
    capacity: start.capacity,
  }));
}

function toAlternative(start: DatedStart): Alternative {
  return {
    localStart: start.date.toPlainDateTime(start.time).toString({ smallestUnit: "minute" }),
    capacity: start.capacity,
  };
}

export function rankAlternatives(
  requested: Temporal.PlainDateTime,
  days: AlternativeDay[],
  count: number,
): Alternative[] {
  const requestedDate = requested.toPlainDate();
  const requestedTime = requested.toPlainTime();
  const requestedMinute = minuteOfDay(requestedTime);
  const distance = (start: DatedStart) => Math.abs(minuteOfDay(start.time) - requestedMinute);
  const sameDay = days
    .filter((day) => day.date.equals(requestedDate))
    .flatMap(datedStarts)
    .filter((start) => !start.time.equals(requestedTime))
    .sort((a, b) => distance(a) - distance(b) || Temporal.PlainTime.compare(a.time, b.time));
  const laterDays = days
    .filter((day) => Temporal.PlainDate.compare(day.date, requestedDate) > 0)
    .flatMap(datedStarts)
    .sort(
      (a, b) =>
        Temporal.PlainDate.compare(a.date, b.date) || Temporal.PlainTime.compare(a.time, b.time),
    );
  return [...sameDay, ...laterDays].slice(0, count).map(toAlternative);
}

async function liveBookingsOf(
  db: Kysely<Database>,
  vehicleId: string | null,
  from: Temporal.Instant,
): Promise<Interval[]> {
  if (vehicleId === null) return [];
  const rows = await db
    .selectFrom("appointment")
    .select(["starts_at", "ends_at"])
    .where("vehicle_id", "=", vehicleId)
    .where("status", "in", LIVE_STATUSES)
    .where("ends_at", ">", from.toString())
    .execute();
  return rows.map((row) => ({
    from: parseDbInstant(row.starts_at),
    to: parseDbInstant(row.ends_at),
  }));
}

function clashes(
  bookings: Interval[],
  date: Temporal.PlainDate,
  start: FreeStart,
  timeZone: string,
  durationMinutes: number,
): boolean {
  const resolved = resolveLocalStart(`${date.toString()}T${start.localTime}`, timeZone);
  if (!resolved.ok) return true;
  const from = resolved.start.toInstant();
  const to = resolved.start.add({ minutes: durationMinutes }).toInstant();
  return bookings.some(
    (booking) =>
      Temporal.Instant.compare(booking.from, to) < 0 &&
      Temporal.Instant.compare(booking.to, from) > 0,
  );
}

async function searchDays(
  db: Kysely<Database>,
  args: FindAlternativesArgs,
): Promise<Alternative[]> {
  const earliest = args.now.round({ smallestUnit: "minute", roundingMode: "floor" });
  const days: AlternativeDay[] = [];
  let found: Alternative[] = [];
  let vehicleBookings: Interval[] | null = null;
  for (let offset = 0; offset <= args.withinDays; offset += 1) {
    const date = args.requested.toPlainDate().add({ days: offset });
    if (Temporal.PlainDate.compare(date, args.latestDate) > 0) break;
    if (args.deadline.remainingMs() < ALTERNATIVES_RESERVE_MS) break;
    await args.deadline.applyTo(db);
    vehicleBookings ??= await liveBookingsOf(db, args.vehicleId, earliest);
    const bookings = vehicleBookings;
    const day = await loadDayResources(db, {
      dealershipId: args.dealershipId,
      serviceTypeId: args.serviceTypeId,
      date,
    });
    if (day === null) break;
    const { timeZone } = day.dealership;
    const { durationMinutes } = day.serviceType;
    const starts = freeStarts({
      date,
      timeZone,
      hours: day.hours,
      slotMinutes: day.dealership.slotMinutes,
      durationMinutes,
      res: day.res,
      earliest,
      latestDate: args.latestDate,
    }).filter((start) => !clashes(bookings, date, start, timeZone, durationMinutes));
    days.push({ date, starts });
    found = rankAlternatives(args.requested, days, args.count);
    args.onFound?.(found);
    if (found.length >= args.count) break;
  }
  return found;
}

export function findAlternatives(
  db: Kysely<Database>,
  args: FindAlternativesArgs,
): Promise<Alternative[]> {
  return withSpan("booking.alternatives", { count: args.count, withinDays: args.withinDays }, () =>
    searchDays(db, args),
  );
}
