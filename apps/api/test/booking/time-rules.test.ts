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
    expect(checkBookingTime(input("2027-01-13T10:06"))).toBe("OUTSIDE_WINDOW");
  });

  it("online needs two hours lead", () => {
    expect(checkBookingTime(input("2027-01-13T12:00", { channel: "online" }))).toBe(
      "OUTSIDE_WINDOW",
    );
    expect(checkBookingTime(input("2027-01-13T12:15", { channel: "online" }))).toBeNull();
  });

  it("online must be on the grid", () => {
    expect(checkBookingTime(input("2027-01-14T09:10", { channel: "online" }))).toBe("OFF_GRID");
  });

  it("horizon is sixty local days", () => {
    expect(checkBookingTime(input("2027-03-14T09:00"))).toBeNull();
    expect(checkBookingTime(input("2027-03-15T09:00"))).toBe("OUTSIDE_WINDOW");
  });

  it("job must end by closing", () => {
    expect(checkBookingTime(input("2027-01-14T17:00"))).toBeNull();
    expect(checkBookingTime(input("2027-01-14T17:15"))).toBe("OUTSIDE_HOURS");
  });

  it("closed weekday refused", () => {
    expect(checkBookingTime(input("2027-01-14T09:00", { hours: null }))).toBe("OUTSIDE_HOURS");
  });

  it("closure overlap refused", () => {
    const closures = [
      {
        from: Temporal.Instant.from("2027-01-14T13:00:00Z"),
        to: Temporal.Instant.from("2027-01-14T14:00:00Z"),
      },
    ];
    expect(checkBookingTime(input("2027-01-14T12:30", { closures }))).toBe("OUTSIDE_HOURS");
  });
});
