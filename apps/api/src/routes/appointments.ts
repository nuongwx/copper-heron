import {
  Appointment,
  CancelRequest,
  CreateAppointmentRequest,
  DayBoard,
  DayBoardQuery,
  IdempotencyKeyHeader,
  Problem,
  SlotUnavailableProblem,
} from "@app/contract";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { findAppointmentRow, toAppointment } from "../booking/appointment-view.js";
import { book, type BookDeps, type BookResult } from "../booking/book.js";
import { cancel, type CancelResult } from "../booking/cancel.js";
import { loadDayBoard } from "../booking/day-board.js";
import { problem } from "../http/problem.js";
import { requireDealershipAccess } from "./reference.js";

const BookingHeaders = z.looseObject({ "idempotency-key": IdempotencyKeyHeader });
const AppointmentParams = z.object({ id: z.uuid() });

type ProblemStatus = 400 | 404 | 409 | 422 | 503;

function createdAppointment(result: BookResult): Appointment | null {
  return result.status === 201 ? (result.body as Appointment) : null;
}

function cancelledAppointment(result: CancelResult): Appointment | null {
  return result.status === 200 ? (result.body as Appointment) : null;
}

export function registerAppointmentRoutes(app: FastifyInstance, deps: BookDeps): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.post(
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
  api.post(
    "/appointments/:id/cancel",
    {
      schema: {
        params: AppointmentParams,
        body: CancelRequest,
        response: { 200: Appointment, 400: Problem, 404: Problem, 409: Problem, 503: Problem },
      },
    },
    async (request, reply) => {
      const result = await cancel(deps, {
        staff: request.staff,
        appointmentId: request.params.id,
        reason: request.body.reason,
        requestId: request.id,
      });
      const cancelled = cancelledAppointment(result);
      if (cancelled !== null) return reply.code(200).send(cancelled);
      if ("retryAfterSeconds" in result && result.retryAfterSeconds !== undefined) {
        reply.header("retry-after", String(result.retryAfterSeconds));
      }
      return reply
        .code(result.status as 404 | 409 | 503)
        .type("application/problem+json")
        .send(result.body);
    },
  );

  api.get(
    "/appointments/:id",
    { schema: { params: AppointmentParams, response: { 200: Appointment } } },
    async (request) => {
      const row = await findAppointmentRow(deps.db, request.params.id);
      if (row === undefined || !request.staff.dealershipIds.includes(row.dealership_id)) {
        throw problem("NOT_FOUND", "Appointment not found");
      }
      return toAppointment(row);
    },
  );

  api.get(
    "/appointments",
    { schema: { querystring: DayBoardQuery, response: { 200: DayBoard } } },
    async (request) => {
      const { dealershipId, date } = request.query;
      requireDealershipAccess(request, dealershipId);
      const board = await loadDayBoard(deps.db, {
        dealershipId,
        date: Temporal.PlainDate.from(date),
      });
      if (board === null) throw problem("NOT_FOUND", "Dealership not found");
      return board;
    },
  );
}
