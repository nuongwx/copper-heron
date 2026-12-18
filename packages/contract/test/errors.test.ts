import { describe, expect, it } from "vitest";
import { errorStatus } from "../src/errors.js";

describe("errors", () => {
  it("every error code maps to its RFC 9457 status", () => {
    expect(errorStatus).toEqual({
      VALIDATION_FAILED: 400,
      AUTH_REQUIRED: 401,
      NOT_FOUND: 404,
      PAYLOAD_TOO_LARGE: 413,
      SLOT_UNAVAILABLE: 409,
      VEHICLE_AMBIGUOUS: 409,
      STATE_CHANGED: 409,
      IDEMPOTENCY_KEY_REUSED: 422,
      OUTSIDE_HOURS: 422,
      OFF_GRID: 422,
      OUTSIDE_WINDOW: 422,
      DST_GAP: 422,
      DST_OVERLAP: 422,
      UNSUPPORTED_MEDIA_TYPE: 415,
      RESOURCE_BUSY: 503,
      INTERNAL: 500,
    });
    expect(Object.keys(errorStatus).length).toBe(16);
  });
});
