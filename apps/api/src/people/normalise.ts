import { isSupportedCountry, parsePhoneNumberFromString } from "libphonenumber-js";

export function normaliseEmail(s: string): string {
  return s.trim().toLowerCase();
}

export function normalisePhone(s: string, country: string): string | null {
  const countryCode = country.toUpperCase();
  const parsed = isSupportedCountry(countryCode)
    ? parsePhoneNumberFromString(s, countryCode)
    : parsePhoneNumberFromString(s);
  if (parsed?.isValid() !== true) return null;
  return parsed.number;
}

export function normaliseIdentifier(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
