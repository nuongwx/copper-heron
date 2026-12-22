import { describe, expect, it } from "vitest";
import { freeStarts, type DayResources, type OpeningHours } from "../../src/booking/day-model.js";
import { checkBookingTime } from "../../src/booking/time-rules.js";
import { resolveLocalStart } from "../../src/time/local-time.js";

const NOW = Temporal.Instant.from("2027-01-01T00:00:00Z");
const HORIZON_DAYS = 400;
const MINUTES_PER_DAY = 24 * 60;
const TRIED_EVERY_MINUTES = 5;

const zones = [
  "Europe/London",
  "America/New_York",
  "America/St_Johns",
  "America/Santiago",
  "Australia/Lord_Howe",
  "Asia/Beirut",
  "Asia/Ho_Chi_Minh",
];

const openings = [
  ["00:00", "02:30"],
  ["00:00", "23:59"],
  ["00:10", "04:20"],
  ["01:30", "03:00"],
  ["08:00", "18:00"],
  ["21:00", "23:45"],
];

const alwaysFree: DayResources = {
  bays: [{ id: "bay", name: "Bay" }],
  technicians: [
    {
      id: "technician",
      displayName: "Technician",
      shift: { starts: new Temporal.PlainTime(0), ends: new Temporal.PlainTime(23, 59) },
    },
  ],
  busy: [],
  closures: [],
  load: new Map(),
};

function clockChangesOf(timeZone: string): Temporal.PlainDate[] {
  const dates: Temporal.PlainDate[] = [];
  let at = NOW.toZonedDateTimeISO(timeZone).getTimeZoneTransition("next");
  while (at !== null && at.year === 2027) {
    dates.push(at.subtract({ nanoseconds: 1 }).toPlainDate(), at.toPlainDate());
    at = at.getTimeZoneTransition("next");
  }
  return dates;
}

function listed(
  date: Temporal.PlainDate,
  timeZone: string,
  hours: OpeningHours,
  slotMinutes: number,
  durationMinutes: number,
): string[] {
  return freeStarts({
    date,
    timeZone,
    hours,
    slotMinutes,
    durationMinutes,
    res: alwaysFree,
    earliest: NOW,
    latestDate: NOW.toZonedDateTimeISO(timeZone).toPlainDate().add({ days: HORIZON_DAYS }),
  }).map((start) => start.localTime);
}

interface ResolvedStart {
  time: string;
  start: Temporal.ZonedDateTime;
}

function resolvedStarts(date: Temporal.PlainDate, timeZone: string): ResolvedStart[] {
  const starts: ResolvedStart[] = [];
  for (let minute = 0; minute < MINUTES_PER_DAY; minute += TRIED_EVERY_MINUTES) {
    const wall = new Temporal.PlainTime(Math.floor(minute / 60), minute % 60);
    const time = wall.toString({ smallestUnit: "minute" });
    const resolved = resolveLocalStart(`${date.toString()}T${time}`, timeZone);
    if (resolved.ok) starts.push({ time, start: resolved.start });
  }
  return starts;
}

function accepted(
  starts: ResolvedStart[],
  hours: OpeningHours,
  slotMinutes: number,
  durationMinutes: number,
): string[] {
  return starts
    .filter(({ start }) => {
      const refusal = checkBookingTime({
        start,
        durationMinutes,
        hours,
        closures: [],
        slotMinutes,
        channel: "online",
        onlineMinLeadMinutes: 0,
        horizonDays: HORIZON_DAYS,
        now: NOW,
      });
      return refusal === null;
    })
    .map(({ time }) => time);
}

describe("listed starts and accepted starts", { timeout: 60_000 }, () => {
  it.each(zones)("are the same on every day tried in %s", (timeZone) => {
    const dates = [Temporal.PlainDate.from("2027-06-16"), ...clockChangesOf(timeZone)];
    const differences: unknown[] = [];
    let compared = 0;
    for (const date of dates) {
      const starts = resolvedStarts(date, timeZone);
      for (const [opens, closes] of openings) {
        const hours = {
          opens: Temporal.PlainTime.from(opens),
          closes: Temporal.PlainTime.from(closes),
        };
        for (const slotMinutes of [10, 15, 30]) {
          for (const durationMinutes of [15, 45, 60, 120, 200]) {
            const lists = listed(date, timeZone, hours, slotMinutes, durationMinutes);
            const accepts = accepted(starts, hours, slotMinutes, durationMinutes);
            compared += accepts.length;
            if (lists.join() !== accepts.join()) {
              const day = `${date.toString()} ${opens}-${closes}`;
              differences.push({ day, slotMinutes, durationMinutes, lists, accepts });
            }
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
    expect(differences).toEqual([]);
  });

  it("covers a spring and an autumn change in every zone that has them", () => {
    expect(zones.map((zone) => [zone, new Set(clockChangesOf(zone).map(String)).size > 1])).toEqual(
      zones.map((zone) => [zone, zone !== "Asia/Ho_Chi_Minh"]),
    );
  });

  it("lists the start before the autumn change whose work ends at closing time", () => {
    const hours = {
      opens: Temporal.PlainTime.from("00:00"),
      closes: Temporal.PlainTime.from("02:30"),
    };
    const autumn = Temporal.PlainDate.from("2027-10-31");
    expect(listed(autumn, "Europe/London", hours, 15, 120)).toEqual([
      "00:00",
      "00:15",
      "00:30",
      "00:45",
    ]);
  });
});
