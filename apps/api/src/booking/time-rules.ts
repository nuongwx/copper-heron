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

export type OutsideHoursCause = "closed_day" | "closure" | "opening_hours";

export type TimeRuleRefusal =
  { code: "OFF_GRID" | "OUTSIDE_WINDOW" } | { code: "OUTSIDE_HOURS"; cause: OutsideHoursCause };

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

function outsideHoursCause(input: TimeRuleInput): OutsideHoursCause | null {
  if (input.hours === null) return "closed_day";
  const end = input.start.add({ minutes: input.durationMinutes });
  const startInstant = input.start.toInstant();
  const endInstant = end.toInstant();
  const overlapsClosure = input.closures.some(
    (closure) =>
      Temporal.Instant.compare(startInstant, closure.to) < 0 &&
      Temporal.Instant.compare(endInstant, closure.from) > 0,
  );
  if (overlapsClosure) return "closure";
  if (Temporal.PlainDate.compare(end.toPlainDate(), input.start.toPlainDate()) !== 0) {
    return "opening_hours";
  }
  if (Temporal.PlainTime.compare(input.start.toPlainTime(), input.hours.opens) < 0) {
    return "opening_hours";
  }
  if (Temporal.PlainTime.compare(end.toPlainTime(), input.hours.closes) > 0) {
    return "opening_hours";
  }
  return null;
}

export function checkBookingTime(input: TimeRuleInput): TimeRuleRefusal | null {
  if (!insideWindow(input)) return { code: "OUTSIDE_WINDOW" };
  if (input.channel === "online" && !onGrid(input)) return { code: "OFF_GRID" };
  const cause = outsideHoursCause(input);
  if (cause !== null) return { code: "OUTSIDE_HOURS", cause };
  return null;
}
