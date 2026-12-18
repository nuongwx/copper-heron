import { describe, expect, it } from "vitest";
import type { BookResult } from "../../src/booking/book.js";
import type { CancelResult } from "../../src/booking/cancel.js";
import {
  BEN,
  BEN_ABSENCE,
  benBlocksOverWindow,
  type BlockOutcome,
  bookingRequest,
  bookOn,
  cancelOn,
  capacityAt,
  fill,
  freshDay,
  ids,
  insertBlock,
  isSlotRefusal,
  liveBenBookingsOverWindow,
  liveOverlaps,
  RACE_POOL_MAX,
  RACE_TIMEOUT_MS,
  RACERS,
  REPETITIONS,
  SATURDAY,
  saturdayRequest,
  saturdayTechnicians,
  sleep,
  STAGGER_STEP_MS,
  useRaceDatabase,
  WEDNESDAY,
  withRace,
} from "../support/booking-race.js";
import { runParallel } from "../support/parallel.js";

useRaceDatabase();

describe("booking races", { timeout: RACE_TIMEOUT_MS }, () => {
  it("parallel bookings for one alignment slot: exactly one wins", async ({ task }) => {
    const created: number[] = [];
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        expect(await capacityAt(ids.serviceTypes.alignment, WEDNESDAY, "10:00")).toBe(1);
        const results = await runParallel(RACERS, () =>
          bookOn(race, bookingRequest({ serviceTypeId: ids.serviceTypes.alignment })),
        );
        const wins = results.filter((result) => result.status === 201).length;
        created.push(wins);
        expect(wins).toBe(1);
        expect(results.filter(isSlotRefusal)).toHaveLength(RACERS - 1);
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = { created, ...timing };
  });

  it("parallel oil bookings fill exactly the capacity", async ({ task }) => {
    const created: number[] = [];
    let capacity = 0;
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        capacity = await capacityAt(ids.serviceTypes.oil, WEDNESDAY, "10:00");
        expect(capacity).toBeGreaterThan(1);
        const results = await runParallel(RACERS, () => bookOn(race, bookingRequest()));
        const wins = results.filter((result) => result.status === 201).length;
        created.push(wins);
        expect(wins).toBe(capacity);
        expect(results.filter(isSlotRefusal)).toHaveLength(RACERS - capacity);
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = { capacity, created, ...timing };
  });

  it("booking versus cancel", async ({ task }) => {
    const created: number[] = [];
    let capacity = 0;
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        capacity = await capacityAt(ids.serviceTypes.oil, WEDNESDAY, "10:00");
        expect(capacity).toBeGreaterThan(0);
        const booked = await fill(race, () => bookingRequest(), capacity);
        expect(await capacityAt(ids.serviceTypes.oil, WEDNESDAY, "10:00")).toBe(0);
        const cancelAfterMs = rep * STAGGER_STEP_MS;
        const outcomes = await runParallel<CancelResult | BookResult>(capacity + RACERS, (i) =>
          i < capacity
            ? sleep(cancelAfterMs).then(() => cancelOn(race, booked[i].id))
            : bookOn(race, bookingRequest()),
        );
        const cancels = outcomes.slice(0, capacity).map((outcome) => outcome.status);
        const bookings = outcomes.slice(capacity) as BookResult[];
        const wins = bookings.filter((result) => result.status === 201).length;
        created.push(wins);
        expect(cancels).toEqual(Array.from({ length: capacity }, () => 200));
        expect(wins).toBeLessThanOrEqual(capacity);
        expect(bookings.filter(isSlotRefusal)).toHaveLength(RACERS - wins);
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = { capacity, created, ...timing };
    expect(created.some((wins) => wins >= 1)).toBe(true);
  });

  it("booking versus blocked time (random)", async ({ task }) => {
    const blockInserted: number[] = [];
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        expect(await saturdayTechnicians()).toEqual([BEN]);
        expect(await capacityAt(ids.serviceTypes.oil, SATURDAY, "09:00")).toBe(1);
        const blockAfterMs = rep * STAGGER_STEP_MS;
        const outcomes = await runParallel<BlockOutcome | BookResult>(RACERS + 1, (i) =>
          i === 0
            ? sleep(blockAfterMs).then(() => insertBlock(race.db, BEN_ABSENCE))
            : bookOn(race, saturdayRequest()),
        );
        const block = outcomes[0] as BlockOutcome;
        const bookings = outcomes.slice(1) as BookResult[];
        const wins = bookings.filter((result) => result.status === 201).length;
        expect(wins).toBeLessThanOrEqual(1);
        expect(bookings.filter(isSlotRefusal)).toHaveLength(RACERS - wins);
        blockInserted.push(block.kind === "inserted" ? 1 : 0);
        if (block.kind === "inserted") {
          expect(await benBlocksOverWindow()).toBe(1);
          expect(await liveBenBookingsOverWindow()).toBe(0);
        } else {
          expect(block.kind).toBe("refused");
          expect(await benBlocksOverWindow()).toBe(0);
          expect(await liveBenBookingsOverWindow()).toBe(1);
        }
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = { blockInserted, ...timing };
  });
});
