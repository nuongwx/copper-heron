import type { FastifyError, FastifyInstance } from "fastify";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { isBusyError } from "./busy.js";
import { problemBody, ProblemError } from "./problem.js";
import { errorStatus, type ErrorCode } from "@app/contract";

const sqlState = /^[0-9A-Z]{5}$/;

interface LoggedError {
  [key: string]: unknown;
  type: string;
  message: string;
  stack: string;
}

export function serializeError(err: unknown): LoggedError {
  return describeError(err) as LoggedError;
}

function describeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: "NonError" };
  const e = err as Error & {
    code?: unknown;
    statusCode?: unknown;
    constraint?: unknown;
    table?: unknown;
    validation?: unknown;
  };
  if (typeof e.code === "string" && sqlState.test(e.code)) {
    return { type: e.name, code: e.code, constraint: e.constraint, table: e.table };
  }
  const isClientError = typeof e.statusCode === "number" && e.statusCode < 500;
  if (isClientError || e.validation !== undefined || err instanceof ProblemError) {
    return { type: e.name, code: e.code, statusCode: e.statusCode };
  }
  return { type: e.name, message: e.message, stack: e.stack };
}

function validationPath(instancePath: string): string {
  return instancePath.split("/").filter(Boolean).join(".");
}

export function registerProblemHandlers(app: FastifyInstance, random: () => number): void {
  app.setNotFoundHandler((request, reply) =>
    reply
      .code(errorStatus.NOT_FOUND)
      .type("application/problem+json")
      .send(problemBody("NOT_FOUND", "Route not found", request.id)),
  );

  app.setErrorHandler((error: FastifyError | Error, request, reply) => {
    const send = (code: ErrorCode, detail: string, extensions?: Record<string, unknown>) =>
      reply
        .code(errorStatus[code])
        .type("application/problem+json")
        .send(problemBody(code, detail, request.id, extensions));

    if (error instanceof ProblemError) {
      return send(error.code, error.detail, error.extensions);
    }
    if (isBusyError(error)) {
      reply.header("retry-after", String(1 + Math.floor(random() * 2)));
      return send("RESOURCE_BUSY", "The service is busy, retry shortly");
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      const errors = error.validation.map((v) => ({
        path: validationPath(v.instancePath),
        message: v.message,
      }));
      return send("VALIDATION_FAILED", "Request validation failed", { errors });
    }
    const statusCode = (error as FastifyError).statusCode;
    if (statusCode === 413) return send("PAYLOAD_TOO_LARGE", "Request body is too large");
    if (statusCode === 415) {
      return send("UNSUPPORTED_MEDIA_TYPE", "Content type is not supported");
    }
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      return send("VALIDATION_FAILED", "Request could not be processed");
    }
    request.log.error({ err: error }, "request failed");
    return send("INTERNAL", "Unexpected error");
  });
}
