import { resolveLocalStart } from "../time/local-time.js";

export interface Interval {
  from: Temporal.Instant;
  to: Temporal.Instant;
}

export interface Shift {
  starts: Temporal.PlainTime;
  ends: Temporal.PlainTime;
}

export interface OpeningHours {
  opens: Temporal.PlainTime;
  closes: Temporal.PlainTime;
}

export interface DayResources {
  bays: Array<{ id: string; name: string }>;
  technicians: Array<{ id: string; displayName: string; shift: Shift }>;
  busy: Array<{ kind: "bay" | "technician"; id: string } & Interval>;
  closures: Interval[];
  load: Map<string, number>;
}

export interface FreeResources {
  bays: string[];
  technicians: string[];
}

export interface FreeStart {
  localTime: string;
  capacity: number;
}

export interface FreeStartsInput {
  date: Temporal.PlainDate;
  timeZone: string;
  hours: OpeningHours | null;
  slotMinutes: number;
  durationMinutes: number;
  res: DayResources;
  earliest: Temporal.Instant;
  latestDate: Temporal.PlainDate;
}

function overlaps(a: Interval, from: Temporal.Instant, to: Temporal.Instant): boolean {
  return Temporal.Instant.compare(a.from, to) < 0 && Temporal.Instant.compare(a.to, from) > 0;
}

function isBusy(
  res: DayResources,
  kind: "bay" | "technician",
  id: string,
  from: Temporal.Instant,
  to: Temporal.Instant,
): boolean {
  return res.busy.some(
    (entry) => entry.kind === kind && entry.id === id && overlaps(entry, from, to),
  );
}

function shiftCovers(
  shift: Shift,
  localStart: Temporal.PlainTime,
  localEnd: Temporal.PlainTime,
): boolean {
  return (
    Temporal.PlainTime.compare(shift.starts, localStart) <= 0 &&
    Temporal.PlainTime.compare(localEnd, shift.ends) <= 0
  );
}

export function freePairs(
  res: DayResources,
  from: Temporal.Instant,
  to: Temporal.Instant,
  localStart: Temporal.PlainTime,
  localEnd: Temporal.PlainTime,
): FreeResources {
  if (res.closures.some((closure) => overlaps(closure, from, to))) {
    return { bays: [], technicians: [] };
  }
  return {
    bays: res.bays.filter((bay) => !isBusy(res, "bay", bay.id, from, to)).map((bay) => bay.id),
    technicians: res.technicians
      .filter(
        (technician) =>
          shiftCovers(technician.shift, localStart, localEnd) &&
          !isBusy(res, "technician", technician.id, from, to),
      )
      .map((technician) => technician.id),
  };
}

export function candidates(
  free: FreeResources,
  load: Map<string, number>,
  tieBreak: (a: string, b: string) => number,
  cap: number,
): Array<{ bayId: string; technicianId: string }> {
  const loadOf = (id: string) => load.get(id) ?? 0;
  const pairs = free.bays.flatMap((bayId) =>
    free.technicians.map((technicianId) => ({ bayId, technicianId })),
  );
  return pairs
    .sort(
      (a, b) =>
        loadOf(a.bayId) + loadOf(a.technicianId) - (loadOf(b.bayId) + loadOf(b.technicianId)) ||
        tieBreak(a.bayId, b.bayId) ||
        tieBreak(a.technicianId, b.technicianId),
    )
    .slice(0, cap);
}

function minuteOfDay(time: Temporal.PlainTime): number {
  return time.hour * 60 + time.minute;
}

function gridMinutes(hours: OpeningHours, slotMinutes: number, durationMinutes: number): number[] {
  const first = Math.ceil(minuteOfDay(hours.opens) / slotMinutes) * slotMinutes;
  const last = minuteOfDay(hours.closes) - durationMinutes;
  const minutes: number[] = [];
  for (let minute = first; minute <= last; minute += slotMinutes) minutes.push(minute);
  return minutes;
}

function startAt(input: FreeStartsInput, hours: OpeningHours, minute: number): FreeStart | null {
  const localTime = new Temporal.PlainTime(Math.floor(minute / 60), minute % 60);
  const wire = localTime.toString({ smallestUnit: "minute" });
  const resolved = resolveLocalStart(`${input.date.toString()}T${wire}`, input.timeZone);
  if (!resolved.ok) return null;
  const from = resolved.start.toInstant();
  if (Temporal.Instant.compare(from, input.earliest) < 0) return null;
  const end = resolved.start.add({ minutes: input.durationMinutes });
  if (!end.toPlainDate().equals(input.date)) return null;
  if (Temporal.PlainTime.compare(end.toPlainTime(), hours.closes) > 0) return null;
  const free = freePairs(input.res, from, end.toInstant(), localTime, end.toPlainTime());
  const capacity = Math.min(free.bays.length, free.technicians.length);
  return capacity > 0 ? { localTime: wire, capacity } : null;
}

export function freeStarts(input: FreeStartsInput): FreeStart[] {
  const { hours } = input;
  if (hours === null) return [];
  if (Temporal.PlainDate.compare(input.date, input.latestDate) > 0) return [];
  return gridMinutes(hours, input.slotMinutes, input.durationMinutes).flatMap((minute) => {
    const start = startAt(input, hours, minute);
    return start === null ? [] : [start];
  });
}
