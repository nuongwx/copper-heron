import { Dealership, IdInput, ServiceType } from "@app/contract";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Kysely } from "kysely";
import { z } from "zod";
import { readWithin } from "../db/read-within.js";
import type { Database } from "../db/schema.js";
import { problem } from "../http/problem.js";
import { gateProblems, lookupProblems } from "./problem-responses.js";

export const DealershipParams = z.object({ id: IdInput });

export function requireDealershipAccess(request: FastifyRequest, dealershipId: string): void {
  if (!request.staff.dealershipIds.includes(dealershipId)) {
    throw problem("NOT_FOUND", "Dealership not found");
  }
}

export function registerReferenceRoutes(
  app: FastifyInstance,
  db: Kysely<Database>,
  readLimitMs: number,
): void {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/dealerships",
    { schema: { response: { 200: z.array(Dealership), ...gateProblems } } },
    async (request) => {
      const ids = request.staff.dealershipIds;
      if (ids.length === 0) return [];
      const rows = await readWithin(db, readLimitMs, (trx) =>
        trx
          .selectFrom("dealership")
          .select(["id", "name", "time_zone", "country_code", "slot_minutes"])
          .where("id", "in", ids)
          .orderBy("name")
          .orderBy("id")
          .execute(),
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        timeZone: row.time_zone,
        countryCode: row.country_code,
        slotMinutes: row.slot_minutes,
      }));
    },
  );

  api.get(
    "/dealerships/:id/service-types",
    {
      schema: {
        params: DealershipParams,
        response: { 200: z.array(ServiceType), ...lookupProblems },
      },
    },
    async (request) => {
      requireDealershipAccess(request, request.params.id);
      const rows = await readWithin(db, readLimitMs, (trx) =>
        trx
          .selectFrom("dealership_service_type as dst")
          .innerJoin("service_type as st", "st.id", "dst.service_type_id")
          .select(["st.id", "st.code", "st.name", "st.duration_minutes"])
          .where("dst.dealership_id", "=", request.params.id)
          .orderBy("st.name")
          .orderBy("st.id")
          .execute(),
      );
      return rows.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        durationMinutes: row.duration_minutes,
      }));
    },
  );
}
