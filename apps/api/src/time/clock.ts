export interface Clock {
  now(): Temporal.Instant;
}

export const systemClock: Clock = {
  now: () => Temporal.Now.instant(),
};

export function testClock(iso: string): Clock & {
  set(iso: string): void;
  advance(d: Temporal.DurationLike): void;
} {
  let current = Temporal.Instant.from(iso);
  return {
    now: () => current,
    set(next) {
      current = Temporal.Instant.from(next);
    },
    advance(d) {
      current = current.add(d);
    },
  };
}
