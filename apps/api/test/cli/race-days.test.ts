import { describe, expect, it } from "vitest";
import { firstDayWithStart, SEARCH_DAYS, weekdaysAfter } from "../../scripts/race-days.js";

const FRIDAY = Temporal.PlainDate.from("2026-12-18");

function dates(...values: string[]): Temporal.PlainDate[] {
  return values.map((value) => Temporal.PlainDate.from(value));
}

describe("weekdaysAfter", () => {
  it("lists the weekdays after today within the bound, skipping weekends", () => {
    expect(weekdaysAfter(FRIDAY, SEARCH_DAYS)).toEqual(
      dates(
        "2026-12-21",
        "2026-12-22",
        "2026-12-23",
        "2026-12-24",
        "2026-12-25",
        "2026-12-28",
        "2026-12-29",
        "2026-12-30",
        "2026-12-31",
        "2027-01-01",
      ),
    );
  });

  it("starts with the next weekday", () => {
    expect(weekdaysAfter(Temporal.PlainDate.from("2026-12-15"), SEARCH_DAYS).at(0)).toEqual(
      Temporal.PlainDate.from("2026-12-16"),
    );
  });
});

describe("firstDayWithStart", () => {
  it("moves to the following weekdays when a day has no start", async () => {
    const asked: string[] = [];
    const found = await firstDayWithStart(weekdaysAfter(FRIDAY, SEARCH_DAYS), (date) => {
      asked.push(date.toString());
      return Promise.resolve(date.toString() === "2026-12-23" ? ["10:00", "10:15"] : []);
    });
    expect(found).toEqual({ date: Temporal.PlainDate.from("2026-12-23"), start: "10:00" });
    expect(asked).toEqual(["2026-12-21", "2026-12-22", "2026-12-23"]);
  });

  it("gives up after every day in the bound is full", async () => {
    const asked: string[] = [];
    const window = weekdaysAfter(FRIDAY, SEARCH_DAYS);
    const found = await firstDayWithStart(window, (date) => {
      asked.push(date.toString());
      return Promise.resolve([]);
    });
    expect(found).toBeNull();
    expect(asked).toEqual(window.map((date) => date.toString()));
  });
});
