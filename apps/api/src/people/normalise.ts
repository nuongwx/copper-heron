import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

export function normaliseEmail(s: string): string {
  return s.trim().toLowerCase();
}

export function normalisePhone(s: string, country: string): string | null {
  const parsed = parsePhoneNumberFromString(s, country as CountryCode);
  if (parsed?.isValid() !== true) return null;
  return parsed.number;
}

export function normaliseIdentifier(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
