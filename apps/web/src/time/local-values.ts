export function todayIn(timeZone: string, nowEpochMs: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(nowEpochMs);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function datePartOf(localDateTime: string): string {
  return localDateTime.slice(0, 10);
}

export function clockOf(localDateTime: string): string {
  return localDateTime.slice(11, 16);
}

export function localRange(localStart: string, localEnd: string): string {
  const end =
    datePartOf(localEnd) === datePartOf(localStart)
      ? clockOf(localEnd)
      : `${datePartOf(localEnd)} ${clockOf(localEnd)}`;
  return `${clockOf(localStart)}–${end}`;
}

const MINUTES_PER_HOUR = 60;
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const MONTH_WEEKDAY_SHIFT = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4] as const;

function weekdayIndexOf(year: number, month: number, day: number): number {
  const shiftedYear = month < 3 ? year - 1 : year;
  return (
    (shiftedYear +
      Math.floor(shiftedYear / 4) -
      Math.floor(shiftedYear / 100) +
      Math.floor(shiftedYear / 400) +
      MONTH_WEEKDAY_SHIFT[month - 1] +
      day) %
    7
  );
}

export function dayLabelOf(localDate: string): string {
  const year = Number(localDate.slice(0, 4));
  const month = Number(localDate.slice(5, 7));
  const day = Number(localDate.slice(8, 10));
  return `${WEEKDAY_NAMES[weekdayIndexOf(year, month, day)]} ${String(day)} ${MONTH_NAMES[month - 1]}`;
}

export function minutesOf(clock: string): number {
  return Number(clock.slice(0, 2)) * MINUTES_PER_HOUR + Number(clock.slice(3, 5));
}

export function clockAt(minutes: number): string {
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  const rest = minutes % MINUTES_PER_HOUR;
  return `${String(hours).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}
