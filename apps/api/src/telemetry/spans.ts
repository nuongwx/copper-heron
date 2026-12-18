import { SpanStatusCode, trace } from "@opentelemetry/api";

const tracer = () => trace.getTracer("booking-api");

export function withSpan<T>(
  name: string,
  attributes: Record<string, string | number>,
  fn: () => Promise<T>,
): Promise<T> {
  return tracer().startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn();
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute("error.type", err instanceof Error ? err.name : "unknown");
      throw err;
    } finally {
      span.end();
    }
  });
}
