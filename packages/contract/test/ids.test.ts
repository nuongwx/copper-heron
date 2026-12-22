import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CreateAppointmentRequest, DayBoardQuery } from "../src/appointments.js";
import { AvailabilityQuery } from "../src/availability.js";
import { IdInput } from "../src/reference.js";

const ID = "abcdefab-cdef-4abc-8def-abcdefabcdef";
const UPPER = ID.toUpperCase();

describe("ids in requests", () => {
  it("are read in lower case, the way the database returns them", () => {
    expect(IdInput.parse(UPPER)).toBe(ID);
    expect(IdInput.parse(ID)).toBe(ID);
    expect(DayBoardQuery.parse({ dealershipId: UPPER, date: "2027-01-14" }).dealershipId).toBe(ID);
    expect(AvailabilityQuery.parse({ serviceTypeId: UPPER, date: "2027-01-14" })).toMatchObject({
      serviceTypeId: ID,
    });
    expect(
      CreateAppointmentRequest.parse({
        dealershipId: UPPER,
        serviceTypeId: UPPER,
        localStart: "2027-01-14T09:30",
        vehicle: { identifiers: [{ type: "plate", value: "AB12 CDE" }] },
        contact: { name: "Ann Lee", email: "ann@example.com" },
      }),
    ).toMatchObject({ dealershipId: ID, serviceTypeId: ID });
  });

  it("are still refused when they are not UUIDs", () => {
    expect(IdInput.safeParse("abcdefab").success).toBe(false);
    expect(IdInput.safeParse(`{${ID}}`).success).toBe(false);
  });

  it("have the same JSON Schema as a plain UUID", () => {
    expect(z.toJSONSchema(IdInput, { io: "input" })).toEqual(
      z.toJSONSchema(z.uuid(), { io: "input" }),
    );
  });
});
