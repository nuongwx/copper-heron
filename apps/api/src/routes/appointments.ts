import {
  Appointment,
  CancelRequest,
  CreateAppointmentRequest,
  DayBoard,
  DayBoardQuery,
  IdempotencyKeyHeader,
  IdInput,
  Problem,
  SlotUnavailableProblem,
} from "@app/contract";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { findAppointmentRow, toAppointment } from "../booking/appointment-view.js";
import { book, type BookDeps } from "../booking/book.js";
import { cancel } from "../booking/cancel.js";
import { loadDayBoard } from "../booking/day-board.js";
import { readWithin } from "../db/read-within.js";
import { problem } from "../http/problem.js";
import { bodyProblems, lookupProblems, problemResponse } from "./problem-responses.js";
import { requireDealershipAccess } from "./reference.js";

const BookingHeaders = z.looseObject({ "idempotency-key": IdempotencyKeyHeader });
const AppointmentParams = z.object({ id: IdInput });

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
          ...lookupProblems,
          ...bodyProblems,
          409: problemResponse(z.union([SlotUnavailableProblem, Problem])),
          422: problemResponse(Problem),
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
      if (result.status === 201) {
        return reply
          .code(201)
          .header("location", `/api/appointments/${result.body.id}`)
          .send(result.body);
      }
      return reply.code(result.status).type("application/problem+json").send(result.body);
    },
  );
  api.post(
    "/appointments/:id/cancel",
    {
      schema: {
        params: AppointmentParams,
        body: CancelRequest,
        response: {
          200: Appointment,
          ...lookupProblems,
          ...bodyProblems,
          409: problemResponse(Problem),
        },
      },
    },
    async (request, reply) => {
      const result = await cancel(deps, {
        staff: request.staff,
        appointmentId: request.params.id,
        reason: request.body.reason,
        requestId: request.id,
      });
      if (result.status === 200) return reply.code(200).send(result.body);
      if (result.retryAfterSeconds !== undefined) {
        reply.header("retry-after", String(result.retryAfterSeconds));
      }
      return reply.code(result.status).type("application/problem+json").send(result.body);
    },
  );

  api.get(
    "/appointments/:id",
    { schema: { params: AppointmentParams, response: { 200: Appointment, ...lookupProblems } } },
    async (request) => {
      const row = await readWithin(deps.db, deps.config.readLimitMs, (trx) =>
        findAppointmentRow(trx, request.params.id),
      );
      if (row === undefined || !request.staff.dealershipIds.includes(row.dealership_id)) {
        throw problem("NOT_FOUND", "Appointment not found");
      }
      return toAppointment(row);
    },
  );

  api.get(
    "/appointments",
    { schema: { querystring: DayBoardQuery, response: { 200: DayBoard, ...lookupProblems } } },
    async (request) => {
      const { dealershipId, date } = request.query;
      requireDealershipAccess(request, dealershipId);
      const wanted = { dealershipId, date: Temporal.PlainDate.from(date) };
      const board = await readWithin(deps.db, deps.config.readLimitMs, (trx, renewLimit) =>
        loadDayBoard(trx, wanted, renewLimit),
      );
      if (board === null) throw problem("NOT_FOUND", "Dealership not found");
      return board;
    },
  );
}
