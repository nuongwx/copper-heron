import { describe, expect, it } from "vitest";
import { checkBookingTime, type TimeRuleInput } from "../../src/booking/time-rules.js";
import { resolveLocalStart } from "../../src/time/local-time.js";
import { testClock } from "../../src/time/clock.js";

const ZONE = "Europe/London";
const clock = testClock("2027-01-13T10:07:30Z");

function startAt(local: string): Temporal.ZonedDateTime {
  const resolved = resolveLocalStart(local, ZONE);
  if (!resolved.ok) throw new Error(resolved.code);
  return resolved.start;
}

function input(local: string, overrides: Partial<TimeRuleInput> = {}): TimeRuleInput {
  return {
    start: startAt(local),
    durationMinutes: 60,
    hours: { opens: Temporal.PlainTime.from("08:00"), closes: Temporal.PlainTime.from("18:00") },
    closures: [],
    slotMinutes: 15,
    channel: "staff",
    onlineMinLeadMinutes: 120,
    horizonDays: 60,
    now: clock.now(),
    ...overrides,
  };
}

describe("resolveLocalStart", () => {
  it("gap time refused", () => {
    expect(resolveLocalStart("2027-03-28T01:30", ZONE)).toEqual({ ok: false, code: "DST_GAP" });
  });

  it("overlap time refused", () => {
    expect(resolveLocalStart("2027-10-31T01:30", ZONE)).toEqual({
      ok: false,
      code: "DST_OVERLAP",
    });
  });

  it("normal time resolves", () => {
    const resolved = resolveLocalStart("2027-01-14T09:30", ZONE);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.start.toInstant().toString()).toBe("2027-01-14T09:30:00Z");
  });

  it("Vietnam has no transitions", () => {
    expect(resolveLocalStart("2027-03-28T01:30", "Asia/Ho_Chi_Minh").ok).toBe(true);
  });
});

describe("checkBookingTime", () => {
  it("staff may book now off grid", () => {
    expect(checkBookingTime(input("2027-01-13T10:07"))).toBeNull();
  });

  it("staff cannot book the past minute", () => {
    expect(checkBookingTime(input("2027-01-13T10:06"))).toEqual({ code: "OUTSIDE_WINDOW" });
  });

  it("online needs two hours lead", () => {
    expect(checkBookingTime(input("2027-01-13T12:00", { channel: "online" }))).toEqual({
      code: "OUTSIDE_WINDOW",
    });
    expect(checkBookingTime(input("2027-01-13T12:15", { channel: "online" }))).toBeNull();
  });

  it("online must be on the grid", () => {
    expect(checkBookingTime(input("2027-01-14T09:10", { channel: "online" }))).toEqual({
      code: "OFF_GRID",
    });
  });

  it("horizon is sixty local days", () => {
    expect(checkBookingTime(input("2027-03-14T09:00"))).toBeNull();
    expect(checkBookingTime(input("2027-03-15T09:00"))).toEqual({ code: "OUTSIDE_WINDOW" });
  });

  it("job must end by closing", () => {
    expect(checkBookingTime(input("2027-01-14T17:00"))).toBeNull();
    expect(checkBookingTime(input("2027-01-14T17:15"))).toEqual({
      code: "OUTSIDE_HOURS",
      cause: "opening_hours",
    });
  });

  it("closed weekday refused", () => {
    expect(checkBookingTime(input("2027-01-14T09:00", { hours: null }))).toEqual({
      code: "OUTSIDE_HOURS",
      cause: "closed_day",
    });
  });

  it("closure overlap refused", () => {
    const closures = [
      {
        from: Temporal.Instant.from("2027-01-14T13:00:00Z"),
        to: Temporal.Instant.from("2027-01-14T14:00:00Z"),
      },
    ];
    expect(checkBookingTime(input("2027-01-14T12:30", { closures }))).toEqual({
      code: "OUTSIDE_HOURS",
      cause: "closure",
    });
  });

  it("start before opening is an opening-hours refusal", () => {
    expect(checkBookingTime(input("2027-01-14T07:45"))).toEqual({
      code: "OUTSIDE_HOURS",
      cause: "opening_hours",
    });
  });

  it("a closure outside opening hours is still reported as the closure", () => {
    const closures = [
      {
        from: Temporal.Instant.from("2027-01-14T00:00:00Z"),
        to: Temporal.Instant.from("2027-01-15T00:00:00Z"),
      },
    ];
    expect(checkBookingTime(input("2027-01-14T07:00", { closures }))).toEqual({
      code: "OUTSIDE_HOURS",
      cause: "closure",
    });
  });
});
