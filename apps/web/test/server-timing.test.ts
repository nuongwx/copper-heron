import { expect, test } from "vitest";
import { parseServerTiming } from "../src/api/server-timing.js";

test("parses two metrics", () => {
  expect(parseServerTiming("db;dur=12.3, lock;dur=4.5")).toEqual([
    { name: "db", durMs: 12.3 },
    { name: "lock", durMs: 4.5 },
  ]);
});

test("null header gives empty list", () => {
  expect(parseServerTiming(null)).toEqual([]);
});
