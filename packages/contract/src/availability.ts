import { z } from "zod";
import { IdInput, LocalDate, LocalTime } from "./reference.js";

export const AvailabilityQuery = z.object({
  serviceTypeId: IdInput,
  date: LocalDate,
});

export const Availability = z.object({
  dealershipId: z.uuid(),
  serviceTypeId: z.uuid(),
  date: LocalDate,
  timeZone: z.string(),
  starts: z.array(
    z.object({
      localTime: LocalTime,
      capacity: z.number().int().min(1),
    }),
  ),
});

export type AvailabilityQuery = z.infer<typeof AvailabilityQuery>;
export type Availability = z.infer<typeof Availability>;
