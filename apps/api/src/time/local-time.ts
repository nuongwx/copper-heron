export type LocalStartResult =
  { ok: true; start: Temporal.ZonedDateTime } | { ok: false; code: "DST_GAP" | "DST_OVERLAP" };

export function resolveLocalStart(localStart: string, timeZone: string): LocalStartResult {
  const wall = Temporal.PlainDateTime.from(localStart);
  const earlier = wall.toZonedDateTime(timeZone, { disambiguation: "earlier" });
  const later = wall.toZonedDateTime(timeZone, { disambiguation: "later" });
  if (earlier.epochNanoseconds === later.epochNanoseconds) return { ok: true, start: earlier };
  const bothKeepWallClock =
    Temporal.PlainDateTime.compare(earlier.toPlainDateTime(), wall) === 0 &&
    Temporal.PlainDateTime.compare(later.toPlainDateTime(), wall) === 0;
  return { ok: false, code: bothKeepWallClock ? "DST_OVERLAP" : "DST_GAP" };
}
