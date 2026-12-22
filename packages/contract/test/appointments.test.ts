import { describe, expect, it } from "vitest";
import { CreateAppointmentRequest } from "../src/appointments.js";
import { LocalDate, LocalDateTime, LocalTime } from "../src/reference.js";
import { isValidVin } from "../src/vin.js";
import {
  type CheckDigitComputation,
  usVinWithWrongCheckDigit,
  validUsVin,
  validUsVinWithCheckDigitX,
} from "./fixtures/us-vin.js";

type Identifier = { type: string; value: string; country?: string };

function bookingRequest(overrides: Record<string, unknown> = {}) {
  return {
    dealershipId: "10000000-0000-4000-8000-000000000001",
    serviceTypeId: "30000000-0000-4000-8000-000000000001",
    localStart: "2027-01-14T09:30",
    vehicle: { identifiers: [{ type: "plate", value: "AB12 CDE", country: "GB" }] },
    contact: { name: "Ann Lee", email: "ann@example.com" },
    ...overrides,
  };
}

function withIdentifier(identifier: Identifier) {
  return bookingRequest({ vehicle: { identifiers: [identifier] } });
}

function messagesOf(schema: typeof LocalDate, value: string) {
  return schema.safeParse(value).error?.issues.map((issue) => issue.message) ?? [];
}

function issuePaths(input: unknown) {
  const result = CreateAppointmentRequest.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
}

function expectArithmeticHolds(computation: CheckDigitComputation) {
  expect(computation.steps.map((step) => step.character).join("")).toBe(computation.vin);
  expect(computation.steps.map((step) => step.position)).toEqual(
    Array.from({ length: 17 }, (_, index) => index + 1),
  );
  for (const step of computation.steps) {
    expect(step.product).toBe(step.assignedValue * step.weight);
  }
  const sum = computation.steps.reduce((total, step) => total + step.product, 0);
  expect(sum).toBe(computation.sumOfProducts);
  expect(computation.quotient * 11 + computation.remainder).toBe(sum);
  expect(computation.remainder).toBeLessThan(11);
  expect(computation.checkDigit).toBe(
    computation.remainder === 10 ? "X" : String(computation.remainder),
  );
  expect(computation.vin[8]).toBe(computation.checkDigit);
}

describe("booking contract", () => {
  it("well-formed booking request accepted", () => {
    expect(CreateAppointmentRequest.safeParse(bookingRequest()).success).toBe(true);
    expect(
      CreateAppointmentRequest.safeParse(
        bookingRequest({ alternatives: { count: 10, withinDays: 14 } }),
      ).success,
    ).toBe(true);
  });

  it("booking request rejects seconds in localStart", () => {
    expect(issuePaths(bookingRequest({ localStart: "2027-01-14T09:30:00" }))).toEqual([
      "localStart",
    ]);
  });

  it("impossible dates rejected", () => {
    for (const value of ["2027-02-30T09:00", "2027-01-14T25:00", "2027-13-01T09:00"]) {
      expect(LocalDateTime.safeParse(value).success).toBe(false);
      expect(issuePaths(bookingRequest({ localStart: value }))).toEqual(["localStart"]);
    }
    expect(LocalDateTime.safeParse("2027-01-14T09:60").success).toBe(false);
    expect(LocalDate.safeParse("2027-02-30").success).toBe(false);
    expect(LocalDate.safeParse("2027-02-29").success).toBe(false);
    expect(LocalDate.safeParse("2028-02-29").success).toBe(true);
    expect(LocalDate.safeParse("2000-02-29").success).toBe(true);
    expect(LocalDateTime.safeParse("2027-12-31T23:59").success).toBe(true);
    expect(LocalDateTime.safeParse("2027-01-01T00:00").success).toBe(true);
  });

  it("a date in the wrong shape says which format to use", () => {
    for (const value of ["2027-2-3", "27-02-03", "2027/02/03", "", "2027-02-03T09:00"]) {
      expect(messagesOf(LocalDate, value)).toEqual(["Use the format YYYY-MM-DD."]);
    }
  });

  it("a date with a year outside 2000–2099 says which years are allowed", () => {
    for (const value of ["1999-12-31", "2100-01-01", "0000-01-01", "9999-02-30"]) {
      expect(messagesOf(LocalDate, value)).toEqual(["Use a year from 2000 to 2099."]);
    }
  });

  it("an impossible date says the date does not exist", () => {
    for (const value of [
      "2027-02-30",
      "2027-13-01",
      "2026-02-29",
      "2027-04-31",
      "2027-00-10",
      "2027-01-00",
    ]) {
      expect(messagesOf(LocalDate, value)).toEqual(["This date does not exist."]);
    }
  });

  it("a time in the wrong shape says which format to use", () => {
    for (const value of ["9:30", "09:30:00", "0930", "", "9.30am"]) {
      expect(messagesOf(LocalTime, value)).toEqual(["Use the 24-hour format HH:mm."]);
    }
  });

  it("an impossible time says the time does not exist", () => {
    for (const value of ["25:00", "24:00", "09:60", "99:99"]) {
      expect(messagesOf(LocalTime, value)).toEqual(["This time does not exist."]);
    }
  });

  it("a date-time in the wrong shape says which format to use", () => {
    for (const value of ["2027-01-14 09:30", "2027-01-14T09:30:00", "2027-01-14", "09:30", ""]) {
      expect(messagesOf(LocalDateTime, value)).toEqual(["Use the format YYYY-MM-DDTHH:mm."]);
    }
  });

  it("a date-time with a year outside 2000–2099 says which years are allowed", () => {
    for (const value of ["1999-12-31T09:00", "2100-01-01T09:00", "2100-02-30T25:00"]) {
      expect(messagesOf(LocalDateTime, value)).toEqual(["Use a year from 2000 to 2099."]);
    }
  });

  it("a date-time with an impossible date or time says which part does not exist", () => {
    for (const value of [
      "2027-02-30T09:00",
      "2027-13-01T09:00",
      "2026-02-29T09:00",
      "2027-02-30T25:00",
    ]) {
      expect(messagesOf(LocalDateTime, value)).toEqual(["This date does not exist."]);
    }
    for (const value of ["2027-01-14T25:00", "2027-01-14T09:60", "2027-01-14T24:00"]) {
      expect(messagesOf(LocalDateTime, value)).toEqual(["This time does not exist."]);
    }
  });

  it("valid local values carry no message", () => {
    expect(messagesOf(LocalDate, "2028-02-29")).toEqual([]);
    expect(messagesOf(LocalTime, "23:59")).toEqual([]);
    expect(messagesOf(LocalDateTime, "2099-12-31T00:00")).toEqual([]);
  });

  it("messages never repeat the value", () => {
    for (const value of ["2027-02-30", "1999-12-31", "2027/02/30"]) {
      for (const message of messagesOf(LocalDate, value)) expect(message).not.toContain(value);
    }
    for (const value of ["2027-02-30T25:00", "2027-01-14T25:00", "2100-01-01T09:00"]) {
      for (const message of messagesOf(LocalDateTime, value)) expect(message).not.toContain(value);
    }
    for (const message of messagesOf(LocalTime, "25:00")) expect(message).not.toContain("25:00");
  });

  it("identifier with no letter or digit rejected", () => {
    for (const value of ["--", "..."]) {
      expect(issuePaths(withIdentifier({ type: "other", value }))).toEqual([
        "vehicle.identifiers.0.value",
      ]);
    }
  });

  it("email with surrounding spaces accepted", () => {
    const result = CreateAppointmentRequest.safeParse(
      bookingRequest({ contact: { name: "Ann Lee", email: " Ann@Example.com " } }),
    );
    expect(result.success).toBe(true);
    expect(result.data?.contact.email).toBe("Ann@Example.com");
  });

  it("years outside 2000–2099 rejected", () => {
    for (const value of ["0000-01-01", "9999-12-31", "1999-12-31", "2100-01-01"]) {
      expect(LocalDate.safeParse(value).success).toBe(false);
      expect(LocalDateTime.safeParse(`${value}T09:00`).success).toBe(false);
    }
    expect(LocalDate.safeParse("2000-01-01").success).toBe(true);
    expect(LocalDate.safeParse("2099-12-31").success).toBe(true);
  });

  it("vin format enforced", () => {
    expectArithmeticHolds(validUsVin);
    expectArithmeticHolds(validUsVinWithCheckDigitX);

    const vinPath = ["vehicle.identifiers.0.value"];
    const vin = validUsVin.vin;
    expect(issuePaths(withIdentifier({ type: "vin", value: vin.slice(0, 16) }))).toEqual(vinPath);
    expect(issuePaths(withIdentifier({ type: "vin", value: `${vin}1` }))).toEqual(vinPath);
    for (const letter of ["I", "O", "Q"]) {
      const value = `${vin.slice(0, 11)}${letter}${vin.slice(12)}`;
      expect(issuePaths(withIdentifier({ type: "vin", value }))).toEqual(vinPath);
    }
    expect(issuePaths(withIdentifier({ type: "vin", value: "N/A" }))).toEqual(vinPath);

    expect(issuePaths(withIdentifier({ type: "vin", value: vin, country: "US" }))).toEqual([]);
    expect(
      issuePaths(
        withIdentifier({ type: "vin", value: validUsVinWithCheckDigitX.vin, country: "US" }),
      ),
    ).toEqual([]);
    expect(
      issuePaths(withIdentifier({ type: "vin", value: usVinWithWrongCheckDigit, country: "US" })),
    ).toEqual(vinPath);
    expect(
      issuePaths(withIdentifier({ type: "vin", value: usVinWithWrongCheckDigit, country: "GB" })),
    ).toEqual([]);
    expect(issuePaths(withIdentifier({ type: "vin", value: usVinWithWrongCheckDigit }))).toEqual(
      [],
    );

    expect(isValidVin("1g4ah59h45-g118341", "US")).toBe(true);
    expect(isValidVin("1G4 AH59H4 5G118341", "US")).toBe(true);
  });

  it("control characters rejected", () => {
    expect(
      issuePaths(bookingRequest({ contact: { name: "Ann\u0000Lee", email: "ann@example.com" } })),
    ).toEqual(["contact.name"]);
    expect(
      issuePaths(bookingRequest({ contact: { name: "Ann Lee", phone: "0123\u001f456" } })),
    ).toEqual(["contact.phone"]);
    expect(issuePaths(withIdentifier({ type: "plate", value: "AB12\u0000CDE" }))).toEqual([
      "vehicle.identifiers.0.value",
    ]);
  });

  it("contact needs email or phone", () => {
    expect(issuePaths(bookingRequest({ contact: { name: "Ann Lee" } }))).toEqual(["contact"]);
    expect(
      issuePaths(bookingRequest({ contact: { name: "Ann Lee", phone: "+44 20 7946 0000" } })),
    ).toEqual([]);
    expect(issuePaths(bookingRequest({ contact: { name: "   ", phone: "0123" } }))).toEqual([
      "contact.name",
    ]);
  });

  it("identifiers capped at five", () => {
    const identifier = { type: "plate", value: "AB12 CDE" };
    expect(
      issuePaths(bookingRequest({ vehicle: { identifiers: Array(5).fill(identifier) } })),
    ).toEqual([]);
    expect(
      issuePaths(bookingRequest({ vehicle: { identifiers: Array(6).fill(identifier) } })),
    ).toEqual(["vehicle.identifiers"]);
    expect(issuePaths(bookingRequest({ vehicle: { identifiers: [] } }))).toEqual([
      "vehicle.identifiers",
    ]);
  });

  it("unknown key rejected", () => {
    expect(issuePaths(bookingRequest({ status: "confirmed" }))).toEqual([""]);
  });

  it("alternatives withinDays capped at 14", () => {
    expect(issuePaths(bookingRequest({ alternatives: { count: 3, withinDays: 15 } }))).toEqual([
      "alternatives.withinDays",
    ]);
  });
});
