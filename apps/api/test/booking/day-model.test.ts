import { describe, expect, it } from "vitest";
import {
  candidates,
  freePairs,
  freeStarts,
  type DayResources,
} from "../../src/booking/day-model.js";

const ZONE = "Europe/London";
const THURSDAY = Temporal.PlainDate.from("2027-01-14");
const HOURS = { opens: Temporal.PlainTime.from("08:00"), closes: Temporal.PlainTime.from("18:00") };
const ALL_DAY_SHIFT = {
  starts: Temporal.PlainTime.from("08:00"),
  ends: Temporal.PlainTime.from("18:00"),
};

function at(iso: string): Temporal.Instant {
  return Temporal.Instant.from(iso);
}

function resources(overrides: Partial<DayResources> = {}): DayResources {
  return {
    bays: [
      { id: "bayA", name: "Lift A" },
      { id: "bayB", name: "Lift B" },
    ],
    technicians: [
      { id: "techX", displayName: "X", shift: ALL_DAY_SHIFT },
      { id: "techY", displayName: "Y", shift: ALL_DAY_SHIFT },
    ],
    busy: [],
    closures: [],
    load: new Map(),
    ...overrides,
  };
}

function startsFor(
  res: DayResources,
  overrides: Partial<Parameters<typeof freeStarts>[0]> = {},
): Array<{ localTime: string; capacity: number }> {
  return freeStarts({
    date: THURSDAY,
    timeZone: ZONE,
    hours: HOURS,
    slotMinutes: 15,
    durationMinutes: 60,
    res,
    earliest: at("2027-01-01T00:00:00Z"),
    latestDate: Temporal.PlainDate.from("2027-12-31"),
    ...overrides,
  });
}

function between(
  starts: Array<{ localTime: string; capacity: number }>,
  from: string,
  to: string,
): Array<{ localTime: string; capacity: number }> {
  return starts.filter((s) => s.localTime >= from && s.localTime <= to);
}

describe("freeStarts", () => {
  it("empty day lists every grid start", () => {
    const starts = startsFor(resources());
    expect(starts.at(0)?.localTime).toBe("08:00");
    expect(starts.at(-1)?.localTime).toBe("17:00");
    expect(starts).toHaveLength(37);
    expect(starts.every((s) => s.capacity === 2)).toBe(true);
  });

  it("busy bay reduces capacity", () => {
    const starts = startsFor(
      resources({
        busy: [
          {
            kind: "bay",
            id: "bayA",
            from: at("2027-01-14T09:00:00Z"),
            to: at("2027-01-14T10:00:00Z"),
          },
        ],
      }),
    );
    const reduced = starts.filter((s) => s.capacity === 1).map((s) => s.localTime);
    expect(reduced).toEqual(["08:15", "08:30", "08:45", "09:00", "09:15", "09:30", "09:45"]);
    expect(starts.filter((s) => s.capacity === 2)).toHaveLength(37 - 7);
  });

  it("technician shift bounds starts", () => {
    const starts = startsFor(
      resources({
        technicians: [
          {
            id: "techX",
            displayName: "X",
            shift: {
              starts: Temporal.PlainTime.from("10:00"),
              ends: Temporal.PlainTime.from("16:30"),
            },
          },
        ],
      }),
    );
    expect(starts.at(0)?.localTime).toBe("10:00");
    expect(starts.at(-1)?.localTime).toBe("15:30");
  });

  it("blocked technician excluded", () => {
    const starts = startsFor(
      resources({
        technicians: [{ id: "techX", displayName: "X", shift: ALL_DAY_SHIFT }],
        busy: [
          {
            kind: "technician",
            id: "techX",
            from: at("2027-01-14T13:00:00Z"),
            to: at("2027-01-14T17:00:00Z"),
          },
        ],
      }),
    );
    expect(between(starts, "12:15", "16:45")).toEqual([]);
    expect(starts.map((s) => s.localTime)).toContain("12:00");
    expect(starts.map((s) => s.localTime)).toContain("17:00");
  });

  it("closure removes the day", () => {
    const starts = startsFor(
      resources({
        closures: [{ from: at("2027-01-14T00:00:00Z"), to: at("2027-01-15T00:00:00Z") }],
      }),
    );
    expect(starts).toEqual([]);
  });

  it("earliest trims the past", () => {
    const starts = startsFor(resources(), { earliest: at("2027-01-14T11:07:00Z") });
    expect(starts.at(0)?.localTime).toBe("11:15");
  });

  it("DST day keeps the normal grid", () => {
    const starts = startsFor(resources(), {
      date: Temporal.PlainDate.from("2027-03-28"),
      hours: { opens: Temporal.PlainTime.from("09:00"), closes: Temporal.PlainTime.from("13:00") },
    });
    expect(starts.at(0)?.localTime).toBe("09:00");
    expect(starts.at(-1)?.localTime).toBe("12:00");
    expect(starts).toHaveLength(13);
  });

  it("gap and overlap starts are skipped", () => {
    const nightHours = {
      opens: Temporal.PlainTime.from("00:00"),
      closes: Temporal.PlainTime.from("04:00"),
    };
    const nightShift = { starts: nightHours.opens, ends: nightHours.closes };
    const res = resources({
      technicians: [{ id: "techX", displayName: "X", shift: nightShift }],
    });
    for (const date of ["2027-03-28", "2027-10-31"]) {
      const times = startsFor(res, {
        date: Temporal.PlainDate.from(date),
        hours: nightHours,
      }).map((s) => s.localTime);
      expect({ date, times: times.filter((t) => t.startsWith("01:")) }).toEqual({
        date,
        times: [],
      });
      expect({ date, first: times.at(0) }).toEqual({ date, first: "00:00" });
    }
  });

  it("no starts after the horizon", () => {
    expect(startsFor(resources(), { latestDate: THURSDAY.subtract({ days: 1 }) })).toEqual([]);
    expect(startsFor(resources(), { latestDate: THURSDAY })).toHaveLength(37);
  });

  it("closed day lists no starts", () => {
    expect(startsFor(resources(), { hours: null })).toEqual([]);
  });
});

describe("freePairs", () => {
  it("closure blocks pairs", () => {
    const res = resources({
      closures: [{ from: at("2027-01-14T12:00:00Z"), to: at("2027-01-14T14:00:00Z") }],
    });
    expect(
      freePairs(
        res,
        at("2027-01-14T13:00:00Z"),
        at("2027-01-14T14:00:00Z"),
        Temporal.PlainTime.from("13:00"),
        Temporal.PlainTime.from("14:00"),
      ),
    ).toEqual({ bays: [], technicians: [] });
  });
});

describe("candidates", () => {
  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  it("candidates prefer the least loaded pair", () => {
    const load = new Map([
      ["bayA", 2],
      ["bayB", 0],
      ["techX", 1],
      ["techY", 0],
    ]);
    const ordered = candidates(
      { bays: ["bayA", "bayB"], technicians: ["techX", "techY"] },
      load,
      byId,
      24,
    );
    expect(ordered.at(0)).toEqual({ bayId: "bayB", technicianId: "techY" });
    expect(ordered.at(-1)).toEqual({ bayId: "bayA", technicianId: "techX" });
  });

  it("candidate cap", () => {
    const bays = ["b1", "b2", "b3", "b4", "b5"];
    const technicians = ["t1", "t2", "t3", "t4", "t5", "t6"];
    expect(candidates({ bays, technicians }, new Map(), byId, 24)).toHaveLength(24);
  });

  it("equal loads follow the tie-break", () => {
    const reversed = (a: string, b: string) => byId(b, a);
    const ordered = candidates(
      { bays: ["bayA", "bayB"], technicians: ["techX", "techY"] },
      new Map(),
      reversed,
      24,
    );
    expect(ordered).toEqual([
      { bayId: "bayB", technicianId: "techY" },
      { bayId: "bayB", technicianId: "techX" },
      { bayId: "bayA", technicianId: "techY" },
      { bayId: "bayA", technicianId: "techX" },
    ]);
  });
});
