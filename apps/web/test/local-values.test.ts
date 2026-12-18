import { expect, test } from "vitest";
import { clockAt, dayLabelOf, minutesOf } from "../src/time/local-values.js";

test("day label names the weekday, day and month of a local date", () => {
  expect(dayLabelOf("2026-12-22")).toBe("Tue 22 Dec");
  expect(dayLabelOf("2027-07-15")).toBe("Thu 15 Jul");
  expect(dayLabelOf("2028-02-29")).toBe("Tue 29 Feb");
  let date = Temporal.PlainDate.from("2026-01-01");
  while (Temporal.PlainDate.compare(date, Temporal.PlainDate.from("2030-12-31")) <= 0) {
    const weekday = date.toLocaleString("en-US", { calendar: "gregory", weekday: "short" });
    const month = date.toLocaleString("en-US", { calendar: "gregory", month: "short" });
    expect(dayLabelOf(date.toString())).toBe(`${weekday} ${String(date.day)} ${month}`);
    date = date.add({ days: 1 });
  }
});

test("clock values convert to minutes and back", () => {
  expect(minutesOf("00:00")).toBe(0);
  expect(minutesOf("09:30")).toBe(570);
  expect(minutesOf("23:59")).toBe(1439);
  expect(clockAt(570)).toBe("09:30");
  expect(clockAt(0)).toBe("00:00");
  expect(clockAt(1425)).toBe("23:45");
});
