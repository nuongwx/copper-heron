import { describe, expect, it } from "vitest";
import { identityLockKeys } from "../../src/booking/locks.js";
import { normaliseEmail, normaliseIdentifier, normalisePhone } from "../../src/people/normalise.js";

const GROUP = "10000000-0000-4000-8000-000000000001";

type Key = [number, number];

function ascending(keys: Key[]): boolean {
  return keys.slice(1).every((key, i) => {
    const previous = keys[i];
    return previous[0] < key[0] || (previous[0] === key[0] && previous[1] <= key[1]);
  });
}

const identifiers = [
  { type: "vin", normalised: "1HGCM82633A004352" },
  { type: "plate", normalised: "AB12CDE" },
  { type: "chassis", normalised: "KDJ1250001234" },
  { type: "plate", normalised: "51F12345" },
  { type: "other", normalised: "FLEET0042" },
  { type: "authority_issued", normalised: "RG4471" },
];

describe("normaliseEmail", () => {
  it("email case and whitespace match one customer", () => {
    expect(normaliseEmail(" Ann@Example.com ")).toBe("ann@example.com");
    expect(normaliseEmail("ann@example.com")).toBe("ann@example.com");
  });
});

describe("normalisePhone", () => {
  it("national and international phone forms match", () => {
    const international = normalisePhone("+44 20 7946 0000", "GB");
    expect(international).toBe("+442079460000");
    expect(normalisePhone("020 7946 0000", "GB")).toBe(international);
  });

  it("invalid phone returns null", () => {
    expect(normalisePhone("07700 900123", "GB")).toBeNull();
    expect(normalisePhone("12", "GB")).toBeNull();
    expect(normalisePhone("not a number", "GB")).toBeNull();
  });

  it("reads a national number in the dealership's country", () => {
    expect(normalisePhone("028 3822 9999", "VN")).toBe("+842838229999");
  });

  it("reads a lower-case country code as its upper-case form", () => {
    expect(normalisePhone("020 7946 0000", "gb")).toBe("+442079460000");
    expect(normalisePhone("028 3822 9999", "vn")).toBe("+842838229999");
  });

  it("reads an international number whatever the dealership's country", () => {
    expect(normalisePhone("+64 21 123 4567", "AQ")).toBe("+64211234567");
    expect(normalisePhone("+44 20 7946 0000", "ZZ")).toBe("+442079460000");
    expect(normalisePhone("+44 20 7946 0000", "G")).toBe("+442079460000");
  });

  it("finds no number in a national form under a country libphonenumber does not know", () => {
    expect(normalisePhone("021 123 4567", "AQ")).toBeNull();
    expect(normalisePhone("020 7946 0000", "ZZ")).toBeNull();
    expect(normalisePhone("020 7946 0000", "G")).toBeNull();
  });
});

describe("normaliseIdentifier", () => {
  it("identifier normalisation", () => {
    for (const raw of ["ab12 cde", "AB12-CDE", "AB12CDE"]) {
      expect(normaliseIdentifier(raw)).toBe("AB12CDE");
    }
  });

  it("drops every character outside A-Z and 0-9", () => {
    expect(normaliseIdentifier(" 1hg.cm8/2633_a004352 ")).toBe("1HGCM82633A004352");
    expect(normaliseIdentifier("ÄB-12")).toBe("B12");
  });
});

describe("identityLockKeys", () => {
  it("identity lock keys are sorted and stable", () => {
    const forward = identityLockKeys({
      dealerGroupId: GROUP,
      email: "ann@example.com",
      phone: "+442079460000",
      identifiers,
    });
    const reversed = identityLockKeys({
      dealerGroupId: GROUP,
      email: "ann@example.com",
      phone: "+442079460000",
      identifiers: [...identifiers].reverse(),
    });
    expect(reversed).toEqual(forward);
    expect(forward.map(([namespace]) => namespace)).toEqual([1, 2, 3, 3, 3, 3, 3, 3]);
    expect(ascending(forward)).toBe(true);
  });

  it("sorts identifier keys as signed numbers", () => {
    const keys = identityLockKeys({ dealerGroupId: GROUP, email: null, phone: null, identifiers });
    const signs = new Set(keys.map(([, key]) => Math.sign(key)));
    expect(signs).toEqual(new Set([-1, 1]));
    expect(ascending(keys)).toBe(true);
  });

  it("every key is a signed 32-bit integer", () => {
    const keys = identityLockKeys({
      dealerGroupId: GROUP,
      email: "ann@example.com",
      phone: "+442079460000",
      identifiers,
    });
    for (const [, key] of keys) {
      expect(Number.isInteger(key)).toBe(true);
      expect(key).toBeGreaterThanOrEqual(-(2 ** 31));
      expect(key).toBeLessThan(2 ** 31);
    }
  });

  it("leaves out absent email and phone", () => {
    expect(
      identityLockKeys({ dealerGroupId: GROUP, email: null, phone: null, identifiers: [] }),
    ).toEqual([]);
    const phoneOnly = identityLockKeys({
      dealerGroupId: GROUP,
      email: null,
      phone: "+442079460000",
      identifiers: [],
    });
    expect(phoneOnly.map(([namespace]) => namespace)).toEqual([2]);
  });

  it("the same value in another dealer group gets another key", () => {
    const args = { email: "ann@example.com", phone: null, identifiers: [] };
    const here = identityLockKeys({ dealerGroupId: GROUP, ...args });
    const there = identityLockKeys({
      dealerGroupId: "10000000-0000-4000-8000-000000000002",
      ...args,
    });
    expect(here).not.toEqual(there);
  });

  it("an identifier's type is part of its key", () => {
    const plate = identityLockKeys({
      dealerGroupId: GROUP,
      email: null,
      phone: null,
      identifiers: [{ type: "plate", normalised: "AB12CDE" }],
    });
    const other = identityLockKeys({
      dealerGroupId: GROUP,
      email: null,
      phone: null,
      identifiers: [{ type: "other", normalised: "AB12CDE" }],
    });
    expect(plate).not.toEqual(other);
  });
});
