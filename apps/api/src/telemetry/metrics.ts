import {
  metrics as otelMetrics,
  type Counter,
  type Histogram,
  type Meter,
} from "@opentelemetry/api";
import type pg from "pg";

export type BookingOutcome =
  | "created"
  | "refused"
  | "replayed"
  | "rule_violation"
  | "not_found"
  | "invalid"
  | "busy"
  | "error";

export type RefusalMetricReason =
  "no_bay" | "no_technician" | "vehicle_busy" | "taken" | "vehicle_ambiguous";

export type LockName = "idempotency" | "identity" | "vehicle" | "dealership";

export interface BookingMetrics {
  readonly bookingAttempts: Counter<{ outcome: BookingOutcome }>;
  readonly bookingRefusals: Counter<{ reason: RefusalMetricReason }>;
  readonly lockWaitSeconds: Histogram<{ lock: LockName }>;
  readonly bookingDurationSeconds: Histogram;
  readonly deadlockRetries: Counter;
}

const SECONDS_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];

function meter(): Meter {
  return otelMetrics.getMeter("booking-api");
}

function createInstruments(): BookingMetrics {
  const m = meter();
  return {
    bookingAttempts: m.createCounter("booking_attempts", {
      description: "Booking requests by outcome",
    }),
    bookingRefusals: m.createCounter("booking_refusals", {
      description: "Refused bookings by reason",
    }),
    lockWaitSeconds: m.createHistogram("booking_lock_wait_seconds", {
      description: "Time spent waiting for a booking lock",
      unit: "s",
      advice: { explicitBucketBoundaries: SECONDS_BUCKETS },
    }),
    bookingDurationSeconds: m.createHistogram("booking_duration_seconds", {
      description: "Duration of a booking request",
      unit: "s",
      advice: { explicitBucketBoundaries: SECONDS_BUCKETS },
    }),
    deadlockRetries: m.createCounter("booking_deadlock_retries", {
      description: "Booking transactions retried after a deadlock",
    }),
  };
}

let instruments: BookingMetrics | undefined;

function instrumentsOnFirstUse(): BookingMetrics {
  instruments ??= createInstruments();
  return instruments;
}

export const metrics: BookingMetrics = {
  get bookingAttempts() {
    return instrumentsOnFirstUse().bookingAttempts;
  },
  get bookingRefusals() {
    return instrumentsOnFirstUse().bookingRefusals;
  },
  get lockWaitSeconds() {
    return instrumentsOnFirstUse().lockWaitSeconds;
  },
  get bookingDurationSeconds() {
    return instrumentsOnFirstUse().bookingDurationSeconds;
  },
  get deadlockRetries() {
    return instrumentsOnFirstUse().deadlockRetries;
  },
};

export function registerPoolGauges(pool: pg.Pool): void {
  const gauge = meter().createObservableGauge("db_pool_connections", {
    description: "Database pool connections by state",
  });
  gauge.addCallback((result) => {
    result.observe(pool.totalCount, { state: "total" });
    result.observe(pool.idleCount, { state: "idle" });
    result.observe(pool.waitingCount, { state: "waiting" });
  });
}
