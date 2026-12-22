import { errorStatus, type ErrorCode } from "@app/contract";

const titles: Record<ErrorCode, string> = {
  VALIDATION_FAILED: "Validation failed",
  AUTH_REQUIRED: "Authentication required",
  NOT_FOUND: "Not found",
  PAYLOAD_TOO_LARGE: "Payload too large",
  SLOT_UNAVAILABLE: "Slot unavailable",
  VEHICLE_AMBIGUOUS: "Vehicle ambiguous",
  STATE_CHANGED: "State changed",
  IDEMPOTENCY_KEY_REUSED: "Idempotency key reused",
  OUTSIDE_HOURS: "Outside opening hours",
  OFF_GRID: "Off the slot grid",
  OUTSIDE_WINDOW: "Outside the booking window",
  DST_GAP: "Local time does not exist",
  DST_OVERLAP: "Local time is ambiguous",
  UNSUPPORTED_MEDIA_TYPE: "Unsupported media type",
  RESOURCE_BUSY: "Resource busy",
  INTERNAL: "Internal error",
};

export class ProblemError extends Error {
  readonly code: ErrorCode;
  readonly detail: string;
  readonly extensions: Record<string, unknown>;

  constructor(code: ErrorCode, detail: string, extensions: Record<string, unknown> = {}) {
    super(detail);
    this.name = "ProblemError";
    this.code = code;
    this.detail = detail;
    this.extensions = extensions;
  }
}

export function problem(
  code: ErrorCode,
  detail: string,
  extensions?: Record<string, unknown>,
): ProblemError {
  return new ProblemError(code, detail, extensions);
}

export function problemBody(
  code: ErrorCode,
  detail: string,
  requestId: string,
  extensions: Record<string, unknown> = {},
) {
  return {
    ...extensions,
    type: `/problems/${code.toLowerCase().replaceAll("_", "-")}`,
    title: titles[code],
    status: errorStatus[code],
    detail,
    code,
    requestId,
  };
}
