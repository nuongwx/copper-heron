import { Availability, AvailabilityQuery } from "@app/contract";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Kysely } from "kysely";
import { freeStarts } from "../booking/day-model.js";
import { loadDayResources } from "../booking/day-repo.js";
import type { Database } from "../db/schema.js";
import { problem } from "../http/problem.js";
import type { Clock } from "../time/clock.js";
import { DealershipParams, requireDealershipAccess } from "./reference.js";

export function registerAvailabilityRoutes(
  app: FastifyInstance,
  db: Kysely<Database>,
  clock: Clock,
): void {
  app.withTypeProvider<ZodTypeProvider>().get(
    "/dealerships/:id/availability",
    {
      schema: {
        params: DealershipParams,
        querystring: AvailabilityQuery,
        response: { 200: Availability },
      },
    },
    async (request) => {
      const dealershipId = request.params.id;
      requireDealershipAccess(request, dealershipId);
      const date = Temporal.PlainDate.from(request.query.date);
      const day = await loadDayResources(db, {
        dealershipId,
        serviceTypeId: request.query.serviceTypeId,
        date,
      });
      if (day === null) throw problem("NOT_FOUND", "Service type not offered at this dealership");
      const now = clock.now();
      const timeZone = day.dealership.timeZone;
      const today = now.toZonedDateTimeISO(timeZone).toPlainDate();
      const starts = freeStarts({
        date,
        timeZone,
        hours: day.hours,
        slotMinutes: day.dealership.slotMinutes,
        durationMinutes: day.serviceType.durationMinutes,
        res: day.res,
        earliest: now.round({ smallestUnit: "minute", roundingMode: "floor" }),
        latestDate: today.add({ days: day.dealership.horizonDays }),
      });
      return {
        dealershipId,
        serviceTypeId: day.serviceType.id,
        date: date.toString(),
        timeZone,
        starts,
      };
    },
  );
}
