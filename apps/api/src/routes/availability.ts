import { Availability, AvailabilityQuery } from "@app/contract";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Kysely } from "kysely";
import { freeStarts } from "../booking/day-model.js";
import { loadDayResources } from "../booking/day-repo.js";
import { staffWindow } from "../booking/time-rules.js";
import type { Config } from "../config.js";
import { readWithin } from "../db/read-within.js";
import type { Database } from "../db/schema.js";
import { problem } from "../http/problem.js";
import type { Clock } from "../time/clock.js";
import { lookupProblems } from "./problem-responses.js";
import { DealershipParams, requireDealershipAccess } from "./reference.js";

export interface AvailabilityDeps {
  db: Kysely<Database>;
  clock: Clock;
  config: Config;
}

export function registerAvailabilityRoutes(app: FastifyInstance, deps: AvailabilityDeps): void {
  app.withTypeProvider<ZodTypeProvider>().get(
    "/dealerships/:id/availability",
    {
      schema: {
        params: DealershipParams,
        querystring: AvailabilityQuery,
        response: { 200: Availability, ...lookupProblems },
      },
    },
    async (request) => {
      const dealershipId = request.params.id;
      requireDealershipAccess(request, dealershipId);
      const date = Temporal.PlainDate.from(request.query.date);
      const wanted = { dealershipId, serviceTypeId: request.query.serviceTypeId, date };
      const day = await readWithin(deps.db, deps.config.readLimitMs, (trx, renewLimit) =>
        loadDayResources(trx, wanted, renewLimit),
      );
      if (day === null) throw problem("NOT_FOUND", "Service type not offered at this dealership");
      const timeZone = day.dealership.timeZone;
      const window = staffWindow(deps.clock.now(), timeZone, day.dealership.horizonDays);
      const starts = freeStarts({
        date,
        timeZone,
        hours: day.hours,
        slotMinutes: day.dealership.slotMinutes,
        durationMinutes: day.serviceType.durationMinutes,
        res: day.res,
        earliest: window.earliest,
        latestDate: window.lastDate,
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
