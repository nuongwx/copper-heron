import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { classifyRefusal } from "../../src/booking/refusal.js";
import { requestHash } from "../../src/booking/request-hash.js";

describe("classify refusal", () => {
  const free = { bays: ["bay-1"], technicians: ["tech-1"] };

  it("vehicle busy wins over every resource state", () => {
    expect(classifyRefusal(free, true)).toBe("vehicle_busy");
    expect(classifyRefusal({ bays: [], technicians: [] }, true)).toBe("vehicle_busy");
    expect(classifyRefusal(null, true)).toBe("vehicle_busy");
  });

  it("no free bay of the type is no_bay", () => {
    expect(classifyRefusal({ bays: [], technicians: ["tech-1"] }, false)).toBe("no_bay");
    expect(classifyRefusal({ bays: [], technicians: [] }, false)).toBe("no_bay");
  });

  it("free bays but no free qualified technician is no_technician", () => {
    expect(classifyRefusal({ bays: ["bay-1"], technicians: [] }, false)).toBe("no_technician");
  });

  it("free bays and technicians that all lost on the constraint is taken", () => {
    expect(classifyRefusal(free, false)).toBe("taken");
  });
});

describe("request hash", () => {
  it("is the hex HMAC-SHA-256 of the RFC 8785 form keyed by the secret", () => {
    const body = { b: [1, "x"], a: { d: 1.5, c: null } };
    const canonical = '{"a":{"c":null,"d":1.5},"b":[1,"x"]}';
    const expected = createHmac("sha256", "s3cret").update(canonical, "utf8").digest("hex");
    expect(requestHash(body, "s3cret")).toBe(expected);
  });

  it("ignores key order and depends on the secret and the values", () => {
    const one = requestHash({ a: 1, b: "two" }, "k");
    expect(requestHash({ b: "two", a: 1 }, "k")).toBe(one);
    expect(requestHash({ a: 1, b: "two" }, "other")).not.toBe(one);
    expect(requestHash({ a: 1, b: "three" }, "k")).not.toBe(one);
  });
});
