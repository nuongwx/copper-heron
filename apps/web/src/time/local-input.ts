import { LocalDate, LocalTime } from "@app/contract";

export const DATE_PLACEHOLDER = "YYYY-MM-DD";
export const TIME_PLACEHOLDER = "HH:mm";

export function dateProblemOf(typed: string): string | undefined {
  return LocalDate.safeParse(typed).success ? undefined : "Use YYYY-MM-DD, a date in 2000–2099.";
}

export function timeProblemOf(typed: string): string | undefined {
  return LocalTime.safeParse(typed).success ? undefined : "Use 24-hour HH:mm.";
}
