import { describe, expect, it } from "vitest";
import { rankAlternatives } from "../../src/booking/alternatives.js";

const WEDNESDAY = Temporal.PlainDate.from("2027-01-13");
const THURSDAY = Temporal.PlainDate.from("2027-01-14");
const FRIDAY = Temporal.PlainDate.from("2027-01-15");
const REQUESTED = Temporal.PlainDateTime.from("2027-01-13T10:00");

function day(date: Temporal.PlainDate, times: string[]) {
  return { date, starts: times.map((localTime) => ({ localTime, capacity: 1 })) };
}

function localStarts(ranked: Array<{ localStart: string }>): string[] {
  return ranked.map((alternative) => alternative.localStart);
}

describe("rankAlternatives", () => {
  it("same day before and after by distance", () => {
    const ranked = rankAlternatives(REQUESTED, [day(WEDNESDAY, ["09:00", "10:30", "11:00"])], 10);
    expect(localStarts(ranked)).toEqual([
      "2027-01-13T10:30",
      "2027-01-13T09:00",
      "2027-01-13T11:00",
    ]);
  });

  it("next days follow in order", () => {
    const ranked = rankAlternatives(
      REQUESTED,
      [
        day(FRIDAY, ["08:00", "07:45"]),
        day(WEDNESDAY, ["16:00", "08:00"]),
        day(THURSDAY, ["15:00", "09:30", "10:00"]),
      ],
      10,
    );
    expect(localStarts(ranked)).toEqual([
      "2027-01-13T08:00",
      "2027-01-13T16:00",
      "2027-01-14T09:30",
      "2027-01-14T10:00",
      "2027-01-14T15:00",
      "2027-01-15T07:45",
      "2027-01-15T08:00",
    ]);
  });

  it("count respected", () => {
    const ranked = rankAlternatives(
      REQUESTED,
      [day(WEDNESDAY, ["09:00", "09:30", "10:30", "11:00"]), day(THURSDAY, ["08:00"])],
      3,
    );
    expect(localStarts(ranked)).toEqual([
      "2027-01-13T09:30",
      "2027-01-13T10:30",
      "2027-01-13T09:00",
    ]);
  });

  it("requested time itself excluded", () => {
    const ranked = rankAlternatives(
      REQUESTED,
      [day(WEDNESDAY, ["10:00", "10:15"]), day(THURSDAY, ["10:00"])],
      10,
    );
    expect(localStarts(ranked)).toEqual(["2027-01-13T10:15", "2027-01-14T10:00"]);
  });

  it("carries each start's capacity", () => {
    const ranked = rankAlternatives(
      REQUESTED,
      [{ date: WEDNESDAY, starts: [{ localTime: "10:15", capacity: 2 }] }],
      10,
    );
    expect(ranked).toEqual([{ localStart: "2027-01-13T10:15", capacity: 2 }]);
  });
});
