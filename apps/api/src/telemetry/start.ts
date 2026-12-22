import { FastifyOtelInstrumentation, type FastifyOtelLifecycleHookInfo } from "@fastify/otel";
import type { Span } from "@opentelemetry/api";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { PinoInstrumentation } from "@opentelemetry/instrumentation-pino";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { Config } from "../config.js";

export interface TelemetryOverrides {
  spanExporter?: SpanExporter;
  metricsPort?: number;
}

export interface Telemetry {
  shutdown(): Promise<void>;
}

export type ShutdownOutcome = "stopped" | "timed_out" | "failed";

const TELEMETRY_NAME = "booking-api";
const clientAddressAttributesRemoved = {
  "client.address": undefined,
  "client.port": undefined,
  "network.peer.address": undefined,
  "network.peer.port": undefined,
};

const singleNameToken = /^[\w$@./-]+$/;

function nameHookSpan(span: Span, info: FastifyOtelLifecycleHookInfo): void {
  const handler = info.handler ?? "";
  span.updateName(`${info.hookName} - ${singleNameToken.test(handler) ? handler : "anonymous"}`);
}

export async function shutdownWithin(
  telemetry: Telemetry,
  timeoutMs: number,
): Promise<ShutdownOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<ShutdownOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve("timed_out");
    }, timeoutMs);
  });
  const finished = telemetry.shutdown().then(
    (): ShutdownOutcome => "stopped",
    (): ShutdownOutcome => "failed",
  );
  try {
    return await Promise.race([finished, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const statusMessageRemover: SpanProcessor = {
  onStart: () => undefined,
  onEnding(span) {
    if (span.status.message !== undefined) span.setStatus({ code: span.status.code });
  },
  onEnd: () => undefined,
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

function spanProcessorFor(overrides: TelemetryOverrides): SpanProcessor {
  if (overrides.spanExporter) return new SimpleSpanProcessor({ exporter: overrides.spanExporter });
  return new BatchSpanProcessor({ exporter: new OTLPTraceExporter() });
}

export function startTelemetry(config: Config, overrides: TelemetryOverrides = {}): Telemetry {
  process.env.OTEL_LOGS_EXPORTER ??= "none";
  const metricsPort = overrides.metricsPort ?? config.metricsPort;
  const sdk = new NodeSDK({
    serviceName: TELEMETRY_NAME,
    textMapPropagator: null,
    spanProcessors: [statusMessageRemover, spanProcessorFor(overrides)],
    metricReaders: [
      new PrometheusExporter({
        host: config.metricsListenHost,
        port: metricsPort,
      }),
    ],
    instrumentations: [
      new HttpInstrumentation({
        startIncomingSpanHook: () => clientAddressAttributesRemoved,
        ignoreIncomingRequestHook: (request) => request.socket.localPort === metricsPort,
      }),
      new FastifyOtelInstrumentation({
        registerOnInitialization: true,
        recordExceptions: false,
        lifecycleHook: nameHookSpan,
      }),
      new PgInstrumentation(),
      new PinoInstrumentation(),
    ],
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
}
