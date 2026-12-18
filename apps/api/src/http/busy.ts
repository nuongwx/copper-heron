export class DeadlineExpired extends Error {
  constructor() {
    super("Booking deadline expired");
    this.name = "DeadlineExpired";
  }
}

const busyCodes = new Set(["55P03", "57014"]);
const poolTimeoutMessages = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
]);

export function isBusyError(err: unknown): boolean {
  if (err instanceof DeadlineExpired) return true;
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string") return busyCodes.has(code);
  return poolTimeoutMessages.has(err.message);
}
