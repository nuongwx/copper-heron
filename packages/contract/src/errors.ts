import { z } from "zod";

export const errorStatus = {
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
} as const;

export type ErrorCode = keyof typeof errorStatus;

export const errorCodes = Object.keys(errorStatus) as [ErrorCode, ...ErrorCode[]];

export const ErrorCodeSchema = z.enum(errorCodes);

export const Problem = z.looseObject({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  code: ErrorCodeSchema,
  requestId: z.string(),
});

export type Problem = z.infer<typeof Problem>;
