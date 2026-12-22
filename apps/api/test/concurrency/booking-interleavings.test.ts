import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import type { BookResult } from "../../src/booking/book.js";
import {
  appointmentOf,
  appointmentRows,
  BEN,
  BEN_ABSENCE,
  benBlocksOverWindow,
  bookingRequest,
  bookOn,
  cancelOn,
  capacityAt,
  configWith,
  countOf,
  dealershipLockWaiters,
  fill,
  freshDay,
  holdDealershipLock,
  ids,
  insertBlock,
  liveBenBookingsOverWindow,
  liveOverlaps,
  ownerDb,
  problemOf,
  RACE_LIMIT_MS,
  RACE_POOL_MAX,
  RACE_TIMEOUT_MS,
  REPETITIONS,
  rowLockWaiters,
  saturdayRequest,
  saturdayTechnicians,
  useRaceDatabase,
  waitForLockWaits,
  WEDNESDAY,
  withRace,
} from "../support/booking-race.js";
import { freezeMonotonicClock } from "../support/frozen-clock.js";

useRaceDatabase();

describe("booking interleavings", { timeout: RACE_TIMEOUT_MS }, () => {
  it("booking re-reads a cancel made while it waited", async ({ task }) => {
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        const capacity = await capacityAt(ids.serviceTypes.oil, WEDNESDAY, "10:00");
        const booked = await fill(race, () => bookingRequest(), capacity);
        expect(await capacityAt(ids.serviceTypes.oil, WEDNESDAY, "10:00")).toBe(0);
        const held = await holdDealershipLock(race.db);
        try {
          const pending = bookOn(race, bookingRequest());
          void pending.catch(() => undefined);
          await waitForLockWaits(dealershipLockWaiters(), 1);
          const [victim] = booked;
          expect((await cancelOn(race, victim.id)).status).toBe(200);
          expect(await countOf(dealershipLockWaiters())).toBe(1);
          await held.release();
          const result = await pending;
          expect(result.status).toBe(201);
        } finally {
          await held.release();
        }
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = timing;
  });

  it("booking re-reads under the lock", async ({ task }) => {
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        expect(await saturdayTechnicians()).toEqual([BEN]);
        let pending: Promise<BookResult> | undefined;
        const block = await insertBlock(race.db, BEN_ABSENCE, async () => {
          pending = bookOn(race, saturdayRequest());
          void pending.catch(() => undefined);
          await waitForLockWaits(dealershipLockWaiters(), 1);
        });
        expect(block.kind).toBe("inserted");
        if (pending === undefined) throw new Error("booking never started");
        const result = await pending;
        expect(result.status).toBe(409);
        expect(problemOf(result)).toMatchObject({
          code: "SLOT_UNAVAILABLE",
          reason: "no_technician",
        });
        expect(await liveBenBookingsOverWindow()).toBe(0);
        expect(await liveOverlaps()).toEqual([]);
      }
    });
    task.meta.race = timing;
  });

  it("block refused when a booking holds the slot", async ({ task }) => {
    const timing = await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        const booked = appointmentOf(await bookOn(race, saturdayRequest()));
        expect(booked.technician.id).toBe(BEN);
        expect(await insertBlock(race.db, BEN_ABSENCE)).toEqual({ kind: "refused" });
        expect(await benBlocksOverWindow()).toBe(0);
        expect(await liveBenBookingsOverWindow()).toBe(1);
      }
    });
    task.meta.race = timing;
  });

  it("waiter takes over when the first gives up", async () => {
    const outlastsFirst = configWith({
      BOOKING_DEADLINE_MS: String(2 * RACE_LIMIT_MS),
      LOCK_WAIT_MS: String(RACE_LIMIT_MS),
    });
    await withRace(RACE_POOL_MAX, async (race) => {
      for (let rep = 0; rep < REPETITIONS; rep++) {
        await freshDay();
        const key = randomUUID();
        const body = bookingRequest();
        const monotonic = freezeMonotonicClock();
        const held = await holdDealershipLock(race.db);
        let tookOver: BookResult;
        try {
          const first = bookOn(race, body, { key });
          void first.catch(() => undefined);
          await waitForLockWaits(dealershipLockWaiters(), 1);
          const second = bookOn(race, body, { key, config: outlastsFirst });
          void second.catch(() => undefined);
          await waitForLockWaits(rowLockWaiters(), 1);
          monotonic.set(RACE_LIMIT_MS);
          await held.release();
          const gaveUp = await first;
          expect(gaveUp.status).toBe(503);
          expect(problemOf(gaveUp).code).toBe("RESOURCE_BUSY");
          tookOver = await second;
        } finally {
          await held.release();
          monotonic.restore();
        }
        expect(tookOver.status).toBe(201);
        expect(tookOver.replayed).toBe(false);
        expect(await appointmentRows()).toBe(1);
        const { rows } = await sql<{ status: number }>`
          select response_status as status from idempotency_key where key = ${key}
        `.execute(ownerDb());
        expect(rows).toEqual([{ status: 201 }]);
      }
    });
  });
});
