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
