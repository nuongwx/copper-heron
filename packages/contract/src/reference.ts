import { z } from "zod";

const localDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const localTimePattern = /^(\d{2}):(\d{2})$/;
const localDateTimePattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

const thirtyDayMonths = new Set([4, 6, 9, 11]);

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return thirtyDayMonths.has(month) ? 30 : 31;
}

const messages = {
  dateFormat: "Use the format YYYY-MM-DD.",
  timeFormat: "Use the 24-hour format HH:mm.",
  dateTimeFormat: "Use the format YYYY-MM-DDTHH:mm.",
  yearOutOfRange: "Use a year from 2000 to 2099.",
  noSuchDate: "This date does not exist.",
  noSuchTime: "This time does not exist.",
} as const;

type Problem = string | null;

function calendarDateProblem(year: number, month: number, day: number): Problem {
  if (year < 2000 || year > 2099) return messages.yearOutOfRange;
  if (month < 1 || month > 12) return messages.noSuchDate;
  if (day < 1 || day > daysInMonth(year, month)) return messages.noSuchDate;
  return null;
}

function clockTimeProblem(hour: number, minute: number): Problem {
  if (hour > 23 || minute > 59) return messages.noSuchTime;
  return null;
}

function fields(pattern: RegExp, value: string): number[] | undefined {
  return pattern.exec(value)?.slice(1).map(Number);
}

function localDateProblem(value: string): Problem {
  const parts = fields(localDatePattern, value);
  if (parts === undefined) return messages.dateFormat;
  const [year, month, day] = parts;
  return calendarDateProblem(year, month, day);
}

function localTimeProblem(value: string): Problem {
  const parts = fields(localTimePattern, value);
  if (parts === undefined) return messages.timeFormat;
  const [hour, minute] = parts;
  return clockTimeProblem(hour, minute);
}

function localDateTimeProblem(value: string): Problem {
  const parts = fields(localDateTimePattern, value);
  if (parts === undefined) return messages.dateTimeFormat;
  const [year, month, day, hour, minute] = parts;
  return calendarDateProblem(year, month, day) ?? clockTimeProblem(hour, minute);
}

function checkedBy(problemOf: (value: string) => Problem) {
  return z.string().superRefine((value, ctx) => {
    const problem = problemOf(value);
    if (problem !== null) ctx.addIssue(problem);
  });
}

export const LocalDate = checkedBy(localDateProblem);

export const LocalTime = checkedBy(localTimeProblem);

export const LocalDateTime = checkedBy(localDateTimeProblem);

export const Instant = z.iso.datetime();

export const IdInput = z.uuid().toLowerCase();

export const Dealership = z.object({
  id: z.uuid(),
  name: z.string(),
  timeZone: z.string(),
  countryCode: z.string(),
  slotMinutes: z.number().int(),
});

export const ServiceType = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  durationMinutes: z.number().int(),
});

export type LocalDate = z.infer<typeof LocalDate>;
export type LocalTime = z.infer<typeof LocalTime>;
export type LocalDateTime = z.infer<typeof LocalDateTime>;
export type Instant = z.infer<typeof Instant>;
export type Dealership = z.infer<typeof Dealership>;
export type ServiceType = z.infer<typeof ServiceType>;
