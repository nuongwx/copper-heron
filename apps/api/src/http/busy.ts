import { fieldOf } from "../error-fields.js";

export class DeadlineExpired extends Error {
  constructor() {
    super("Booking deadline expired");
    this.name = "DeadlineExpired";
  }
}

export type RetryAfterSeconds = 1 | 2;

export function drawRetryAfterSeconds(random: () => number): RetryAfterSeconds {
  return random() < 0.5 ? 1 : 2;
}

const busyCodes = new Set(["55P03", "57014"]);
const poolTimeoutMessages = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
]);

export function isBusyError(err: unknown): boolean {
  if (err instanceof DeadlineExpired) return true;
  if (!(err instanceof Error)) return false;
  const code = fieldOf(err, "code");
  if (typeof code === "string") return busyCodes.has(code);
  return poolTimeoutMessages.has(err.message);
}
