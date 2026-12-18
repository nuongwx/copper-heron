export const SEARCH_DAYS = 14;

const LAST_WEEKDAY = 5;

export function weekdaysAfter(today: Temporal.PlainDate, days: number): Temporal.PlainDate[] {
  return Array.from({ length: days }, (_, index) => today.add({ days: index + 1 })).filter(
    (date) => date.dayOfWeek <= LAST_WEEKDAY,
  );
}

export async function firstDayWithStart<T>(
  dates: Temporal.PlainDate[],
  startsOn: (date: Temporal.PlainDate) => Promise<T[]>,
): Promise<{ date: Temporal.PlainDate; start: T } | null> {
  for (const date of dates) {
    const start = (await startsOn(date)).at(0);
    if (start !== undefined) return { date, start };
  }
  return null;
}
