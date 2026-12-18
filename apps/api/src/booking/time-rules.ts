export interface TimeRuleInput {
  start: Temporal.ZonedDateTime;
  durationMinutes: number;
  hours: { opens: Temporal.PlainTime; closes: Temporal.PlainTime } | null;
  closures: Array<{ from: Temporal.Instant; to: Temporal.Instant }>;
  slotMinutes: number;
  channel: "staff" | "online";
  onlineMinLeadMinutes: number;
  horizonDays: number;
  now: Temporal.Instant;
}

export type TimeRuleViolation = "OFF_GRID" | "OUTSIDE_HOURS" | "OUTSIDE_WINDOW";

export interface BookingWindow {
  earliest: Temporal.Instant;
  lastDate: Temporal.PlainDate;
}

export function staffWindow(
  now: Temporal.Instant,
  timeZone: string,
  horizonDays: number,
): BookingWindow {
  return {
    earliest: now.round({ smallestUnit: "minute", roundingMode: "floor" }),
    lastDate: now.toZonedDateTimeISO(timeZone).toPlainDate().add({ days: horizonDays }),
  };
}

function insideWindow(input: TimeRuleInput): boolean {
  const staff = staffWindow(input.now, input.start.timeZoneId, input.horizonDays);
  const earliest =
    input.channel === "staff"
      ? staff.earliest
      : input.now.add({ minutes: input.onlineMinLeadMinutes });
  if (Temporal.Instant.compare(input.start.toInstant(), earliest) < 0) return false;
  return Temporal.PlainDate.compare(input.start.toPlainDate(), staff.lastDate) <= 0;
}

function onGrid(input: TimeRuleInput): boolean {
  const minutesSinceMidnight = input.start.hour * 60 + input.start.minute;
  return (
    input.start.second === 0 &&
    input.start.millisecond === 0 &&
    input.start.microsecond === 0 &&
    input.start.nanosecond === 0 &&
    minutesSinceMidnight % input.slotMinutes === 0
  );
}

function insideHours(input: TimeRuleInput): boolean {
  if (input.hours === null) return false;
  const end = input.start.add({ minutes: input.durationMinutes });
  if (Temporal.PlainDate.compare(end.toPlainDate(), input.start.toPlainDate()) !== 0) return false;
  if (Temporal.PlainTime.compare(input.start.toPlainTime(), input.hours.opens) < 0) return false;
  if (Temporal.PlainTime.compare(end.toPlainTime(), input.hours.closes) > 0) return false;
  const startInstant = input.start.toInstant();
  const endInstant = end.toInstant();
  return !input.closures.some(
    (closure) =>
      Temporal.Instant.compare(startInstant, closure.to) < 0 &&
      Temporal.Instant.compare(endInstant, closure.from) > 0,
  );
}

export function checkBookingTime(input: TimeRuleInput): TimeRuleViolation | null {
  if (!insideWindow(input)) return "OUTSIDE_WINDOW";
  if (input.channel === "online" && !onGrid(input)) return "OFF_GRID";
  if (!insideHours(input)) return "OUTSIDE_HOURS";
  return null;
}
