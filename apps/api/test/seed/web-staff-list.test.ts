import { describe, expect, it } from "vitest";
import { SEEDED_STAFF } from "../../../web/src/staff/seeded-staff.js";
import { SEED_IDS } from "../../src/seed/fixtures.js";
import { seededStaff } from "../../src/seed/seed.js";

describe("web staff picker list", () => {
  it("matches the seeded staff ids and display names", () => {
    const seeded = seededStaff.map((member) => ({ id: member.id, name: member.name }));

    expect(SEEDED_STAFF).toEqual(seeded);
    expect(SEEDED_STAFF.map((member) => member.id)).toEqual(Object.values(SEED_IDS.staff));
  });
});
