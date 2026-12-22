import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { fieldOf } from "../error-fields.js";
import { drawRetryAfterSeconds, isBusyError } from "./busy.js";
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
  const code = fieldOf(err, "code");
  const statusCode = fieldOf(err, "statusCode");
  if (
    typeof code === "string" &&
    sqlState.test(code) &&
    typeof fieldOf(err, "severity") === "string"
  ) {
    return {
      type: err.name,
      code,
      constraint: fieldOf(err, "constraint"),
      table: fieldOf(err, "table"),
    };
  }
  const isClientError = typeof statusCode === "number" && statusCode < 500;
  if (isClientError || fieldOf(err, "validation") !== undefined || err instanceof ProblemError) {
    return { type: err.name, code, statusCode };
  }
  return { type: err.name, message: err.message, stack: err.stack };
}

function validationPath(instancePath: string): string {
  return instancePath.split("/").filter(Boolean).join(".");
}

function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  code: ErrorCode,
  detail: string,
  extensions?: Record<string, unknown>,
): FastifyReply {
  return reply
    .code(errorStatus[code])
    .type("application/problem+json")
    .send(problemBody(code, detail, request.id, extensions));
}

export function sendNotFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendProblem(request, reply, "NOT_FOUND", "Route not found");
}

const requestTargetErrors = new Set(["FST_ERR_BAD_URL", "FST_ERR_MAX_PARAM_LENGTH"]);

export function sendFrameworkError(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  reply.header("x-request-id", request.id);
  if (requestTargetErrors.has(error.code)) {
    void sendProblem(request, reply, "VALIDATION_FAILED", "Request target is not valid");
    return;
  }
  request.log.error({ err: error }, "request failed");
  void sendProblem(request, reply, "INTERNAL", "Unexpected error");
}

export function registerProblemHandlers(app: FastifyInstance, random: () => number): void {
  app.setNotFoundHandler(sendNotFound);

  app.setErrorHandler((error: FastifyError | Error, request, reply) => {
    const send = (code: ErrorCode, detail: string, extensions?: Record<string, unknown>) =>
      sendProblem(request, reply, code, detail, extensions);

    if (error instanceof ProblemError) {
      return send(error.code, error.detail, error.extensions);
    }
    if (isBusyError(error)) {
      reply.header("retry-after", String(drawRetryAfterSeconds(random)));
      return send("RESOURCE_BUSY", "Busy, retry shortly");
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      const errors = error.validation.map((v) => ({
        path: validationPath(v.instancePath),
        message: v.message,
      }));
      return send("VALIDATION_FAILED", "Request validation failed", { errors });
    }
    const statusCode = fieldOf(error, "statusCode");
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
