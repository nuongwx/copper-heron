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

function isCalendarDate(year: number, month: number, day: number): boolean {
  return (
    year >= 2000 &&
    year <= 2099 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
}

function isClockTime(hour: number, minute: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

function fields(pattern: RegExp, value: string): number[] | undefined {
  return pattern.exec(value)?.slice(1).map(Number);
}

function isLocalDate(value: string): boolean {
  const parts = fields(localDatePattern, value);
  if (parts === undefined) return false;
  const [year, month, day] = parts;
  return isCalendarDate(year, month, day);
}

function isLocalTime(value: string): boolean {
  const parts = fields(localTimePattern, value);
  if (parts === undefined) return false;
  const [hour, minute] = parts;
  return isClockTime(hour, minute);
}

function isLocalDateTime(value: string): boolean {
  const parts = fields(localDateTimePattern, value);
  if (parts === undefined) return false;
  const [year, month, day, hour, minute] = parts;
  return isCalendarDate(year, month, day) && isClockTime(hour, minute);
}

export const LocalDate = z
  .string()
  .refine(isLocalDate, "Expected a calendar date YYYY-MM-DD in 2000–2099");

export const LocalTime = z.string().refine(isLocalTime, "Expected a clock time HH:mm");

export const LocalDateTime = z
  .string()
  .refine(isLocalDateTime, "Expected a local date-time YYYY-MM-DDTHH:mm in 2000–2099");

export const Instant = z.iso.datetime();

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
