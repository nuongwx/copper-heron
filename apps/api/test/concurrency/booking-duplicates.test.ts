import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import {
  appointmentOf,
  appointmentRows,
  bookingRequest,
  bookOn,
  countOf,
  defaultConfig,
  freshDay,
  ids,
  liveOverlaps,
  newVin,
  problemOf,
  RACE_POOL_MAX,
  RACE_TIMEOUT_MS,
  RACERS,
  REPETITIONS,
  STARVED_POOL_MAX,
  THURSDAY,
  useRaceDatabase,
  WEDNESDAY,
  withRace,
} from "../support/booking-race.js";
import { runParallel } from "../support/parallel.js";

useRaceDatabase();

describe("duplicate requests and the pool", { timeout: RACE_TIMEOUT_MS }, () => {
  it("same key in parallel books once", async ({ task }) => {
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        const key = randomUUID();
        const body = bookingRequest();
        const results = await runParallel(RACERS, () => bookOn(race, body, { key }));
        expect(await appointmentRows()).toBe(1);
        expect(results.map((result) => result.status)).toEqual(
          Array.from({ length: RACERS }, () => 201),
        );
        expect(results.filter((result) => result.replayed)).toHaveLength(RACERS - 1);
        const [first] = results;
        for (const result of results) expect(result.body).toEqual(first.body);
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = timing;
  });

  it("same key different body in parallel", async ({ task }) => {
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        const key = randomUUID();
        const bodies = [bookingRequest(), bookingRequest({ localStart: `${WEDNESDAY}T11:00` })];
        const results = await runParallel(2, (i) => bookOn(race, bodies[i], { key }));
        expect(results.map((result) => result.status).sort((a, b) => a - b)).toEqual([201, 422]);
        const reused = results.find((result) => result.status === 422);
        expect(reused === undefined ? undefined : problemOf(reused).code).toBe(
          "IDEMPOTENCY_KEY_REUSED",
        );
        expect(await appointmentRows()).toBe(1);
      }
    });
    task.meta.race = timing;
  });

  it("refused bookings with alternatives never starve the pool", async ({ task }) => {
    const timing = await withRace(STARVED_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        const alignment = { serviceTypeId: ids.serviceTypes.alignment };
        appointmentOf(await bookOn(race, bookingRequest(alignment)));
        const timed = await runParallel(3, async () => {
          const started = performance.now();
          const result = await bookOn(
            race,
            bookingRequest({ ...alignment, alternatives: { count: 3, withinDays: 1 } }),
          );
          return { result, elapsedMs: performance.now() - started };
        });
        for (const { result, elapsedMs } of timed) {
          expect(result.status).toBe(409);
          expect(problemOf(result).code).toBe("SLOT_UNAVAILABLE");
          expect(problemOf(result).alternatives?.length).toBeGreaterThan(0);
          expect(elapsedMs).toBeLessThan(defaultConfig.bookingDeadlineMs);
        }
      }
    });
    task.meta.race = timing;
  });

  it("two first-time bookings for one car create one vehicle", async ({ task }) => {
    const starts = [
      ...Array.from({ length: 13 }, (_, i) => [WEDNESDAY, 8 * 60 + 45 * i] as const),
      ...Array.from({ length: RACERS - 13 }, (_, i) => [THURSDAY, 8 * 60 + 45 * i] as const),
    ].map(([date, minute]) => {
      const time = new Temporal.PlainTime(Math.floor(minute / 60), minute % 60);
      return `${date}T${time.toString({ smallestUnit: "minute" })}`;
    });
    const created: number[] = [];
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        const vin = newVin();
        const results = await runParallel(RACERS, (i) =>
          bookOn(race, bookingRequest({ localStart: starts[i] }, vin)),
        );
        const wins = results.filter((result) => result.status === 201);
        const busy = results.filter(
          (result) => result.status === 503 && problemOf(result).code === "RESOURCE_BUSY",
        );
        created.push(wins.length);
        expect(wins.length + busy.length).toBe(RACERS);
        expect(wins.length).toBeGreaterThanOrEqual(2);
        expect(
          await countOf(sql<{ n: string }>`
            select count(*)::text as n from vehicle_identifier where normalised_value = ${vin}
          `),
        ).toBe(1);
        const vehicles = new Set(wins.map((result) => appointmentOf(result).vehicleId));
        expect(vehicles.size).toBe(1);
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = { created, ...timing };
  });
});
