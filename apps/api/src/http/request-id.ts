import { randomBytes } from "node:crypto";
import { trace } from "@opentelemetry/api";

export function genReqId(): string {
  return trace.getActiveSpan()?.spanContext().traceId ?? randomBytes(16).toString("hex");
}
