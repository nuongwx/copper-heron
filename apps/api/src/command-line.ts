import { serializeError } from "./http/error-handler.js";

export function describeFailure(err: unknown): Record<string, unknown> {
  const described: Record<string, unknown> = { ...serializeError(err) };
  if (err instanceof Error && err.cause !== undefined) {
    described.cause = describeFailure(err.cause);
  }
  return described;
}

export function runCommandLine(main: () => Promise<void>): void {
  main().catch((err: unknown) => {
    process.stderr.write(`${JSON.stringify(describeFailure(err))}\n`);
    process.exitCode = 1;
  });
}
