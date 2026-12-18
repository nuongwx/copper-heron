import {
  Appointment,
  CreateAppointmentRequest,
  IdempotencyKeyHeader,
  Problem,
  SlotUnavailableProblem,
} from "@app/contract";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { book, type BookDeps, type BookResult } from "../booking/book.js";

const BookingHeaders = z.looseObject({ "idempotency-key": IdempotencyKeyHeader });

type ProblemStatus = 400 | 404 | 409 | 422 | 503;

function createdAppointment(result: BookResult): Appointment | null {
  return result.status === 201 ? (result.body as Appointment) : null;
}

export function registerAppointmentRoutes(app: FastifyInstance, deps: BookDeps): void {
  app.withTypeProvider<ZodTypeProvider>().post(
    "/appointments",
    {
      schema: {
        headers: BookingHeaders,
        body: CreateAppointmentRequest,
        response: {
          201: Appointment,
          400: Problem,
          404: Problem,
          409: z.union([SlotUnavailableProblem, Problem]),
          422: Problem,
          503: Problem,
        },
      },
    },
    async (request, reply) => {
      const result = await book(deps, {
        staff: request.staff,
        idempotencyKey: request.headers["idempotency-key"],
        request: request.body,
        requestId: request.id,
      });
      if (result.replayed) reply.header("idempotency-replayed", "true");
      if (result.retryAfterSeconds !== undefined) {
        reply.header("retry-after", String(result.retryAfterSeconds));
      }
      const created = createdAppointment(result);
      if (created !== null) {
        return reply.code(201).header("location", `/api/appointments/${created.id}`).send(created);
      }
      return reply
        .code(result.status as ProblemStatus)
        .type("application/problem+json")
        .send(result.body);
    },
  );
}
