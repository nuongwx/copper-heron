import { LocalDate, LocalTime } from "@app/contract";
import type { ZodType } from "zod";

export const DATE_PLACEHOLDER = "YYYY-MM-DD";
export const TIME_PLACEHOLDER = "HH:mm";

function firstProblemOf(schema: ZodType, typed: string): string | undefined {
  const parsed = schema.safeParse(typed);
  return parsed.success ? undefined : parsed.error.issues[0]?.message;
}

export function dateProblemOf(typed: string): string | undefined {
  return firstProblemOf(LocalDate, typed);
}

export function timeProblemOf(typed: string): string | undefined {
  return firstProblemOf(LocalTime, typed);
}
