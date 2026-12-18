import { randomUUID } from "node:crypto";
import type { Insertable } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppointmentStatus, AppointmentTable } from "../../src/db/schema.js";
import { startTestDatabase, type TestDatabase } from "../support/postgres.js";

let t: TestDatabase;

const ids = {
  group: randomUUID(),
  otherGroup: randomUUID(),
  dealership: randomUUID(),
  otherDealership: randomUUID(),
  otherGroupDealership: randomUUID(),
  bayType: randomUUID(),
  skill: randomUUID(),
  serviceType: randomUUID(),
  bay: randomUUID(),
  secondBay: randomUUID(),
  otherDealershipBay: randomUUID(),
  technician: randomUUID(),
  secondTechnician: randomUUID(),
  vehicle: randomUUID(),
  secondVehicle: randomUUID(),
  staff: randomUUID(),
  customer: randomUUID(),
  otherGroupCustomer: randomUUID(),
};

async function insertFixtures(): Promise<void> {
  const { db } = t;
  await db
    .insertInto("dealer_group")
    .values([
      { id: ids.group, name: "Group A", region: "uk" },
      { id: ids.otherGroup, name: "Group B", region: "vn" },
    ])
    .execute();
  await db
    .insertInto("dealership")
    .values([
      {
        id: ids.dealership,
        dealer_group_id: ids.group,
        name: "North",
        time_zone: "Europe/London",
        country_code: "GB",
      },
      {
        id: ids.otherDealership,
        dealer_group_id: ids.group,
        name: "South",
        time_zone: "Europe/London",
        country_code: "GB",
      },
      {
        id: ids.otherGroupDealership,
        dealer_group_id: ids.otherGroup,
        name: "East",
        time_zone: "Asia/Ho_Chi_Minh",
        country_code: "VN",
      },
    ])
    .execute();
  await db.insertInto("bay_type").values({ id: ids.bayType, code: "lift", name: "Lift" }).execute();
  await db
    .insertInto("skill")
    .values({ id: ids.skill, code: "general", name: "General" })
    .execute();
  await db
    .insertInto("service_type")
    .values({
      id: ids.serviceType,
      code: "oil",
      name: "Oil",
      duration_minutes: 60,
      bay_type_id: ids.bayType,
      skill_id: ids.skill,
    })
    .execute();
  await db
    .insertInto("bay")
    .values([
      { id: ids.bay, dealership_id: ids.dealership, bay_type_id: ids.bayType, name: "Lift 1" },
      {
        id: ids.secondBay,
        dealership_id: ids.dealership,
        bay_type_id: ids.bayType,
        name: "Lift 2",
      },
      {
        id: ids.otherDealershipBay,
        dealership_id: ids.otherDealership,
        bay_type_id: ids.bayType,
        name: "Lift 1",
      },
    ])
    .execute();
  await db
    .insertInto("technician")
    .values([
      { id: ids.technician, dealership_id: ids.dealership, display_name: "Ana" },
      { id: ids.secondTechnician, dealership_id: ids.dealership, display_name: "Ben" },
    ])
    .execute();
  await db
    .insertInto("vehicle")
    .values([
      { id: ids.vehicle, dealer_group_id: ids.group },
      { id: ids.secondVehicle, dealer_group_id: ids.group },
    ])
    .execute();
  await db
    .insertInto("staff_member")
    .values({ id: ids.staff, dealer_group_id: ids.group, display_name: "Riley" })
    .execute();
  await db
    .insertInto("customer")
    .values([
      { id: ids.customer, dealer_group_id: ids.group },
      { id: ids.otherGroupCustomer, dealer_group_id: ids.otherGroup },
    ])
    .execute();
}

function booking(
  overrides: Partial<Insertable<AppointmentTable>> = {},
): Insertable<AppointmentTable> {
  return {
    dealer_group_id: ids.group,
    dealership_id: ids.dealership,
    service_type_id: ids.serviceType,
    vehicle_id: ids.vehicle,
    bay_id: ids.bay,
    technician_id: ids.technician,
    local_start: "2027-03-01 09:00",
    time_zone: "Europe/London",
    starts_at: "2027-03-01 09:00:00+00",
    ends_at: "2027-03-01 10:00:00+00",
    status: "confirmed",
    channel: "staff",
    created_by_staff_id: ids.staff,
    ...overrides,
  };
}

function unbuiltStatus(status: string): AppointmentStatus {
  return status as AppointmentStatus;
}

function insert(row: Insertable<AppointmentTable>) {
  return t.db.insertInto("appointment").values(row).returning("id").executeTakeFirstOrThrow();
}

const elsewhere = {
  bay_id: ids.secondBay,
  technician_id: ids.secondTechnician,
  vehicle_id: ids.secondVehicle,
};

beforeAll(async () => {
  t = await startTestDatabase();
  await insertFixtures();
});

afterAll(async () => {
  await t.stop();
});

beforeEach(async () => {
  await t.db.deleteFrom("appointment_party").execute();
  await t.db.deleteFrom("appointment").execute();
});

describe("appointment constraints", () => {
  it("overlapping live bookings on one bay are refused", async () => {
    await insert(booking());
    await expect(
      insert(
        booking({
          technician_id: ids.secondTechnician,
          vehicle_id: ids.secondVehicle,
          starts_at: "2027-03-01 09:30:00+00",
          ends_at: "2027-03-01 10:30:00+00",
        }),
      ),
    ).rejects.toMatchObject({ code: "23P01", constraint: "appointment_bay_no_overlap" });
  });

  it("same for technician and vehicle", async () => {
    await insert(booking());
    await expect(
      insert(booking({ ...elsewhere, technician_id: ids.technician })),
    ).rejects.toMatchObject({ code: "23P01", constraint: "appointment_technician_no_overlap" });
    await expect(insert(booking({ ...elsewhere, vehicle_id: ids.vehicle }))).rejects.toMatchObject({
      code: "23P01",
      constraint: "appointment_vehicle_no_overlap",
    });
  });

  it("cancelled rows do not block", async () => {
    await insert(booking({ status: "cancelled" }));
    await expect(insert(booking())).resolves.toHaveProperty("id");
  });

  it("arrived and completed rows block", async () => {
    const sameBay = { ...elsewhere, bay_id: ids.bay };
    await insert(booking({ status: "arrived" }));
    await expect(insert(booking(sameBay))).rejects.toMatchObject({ code: "23P01" });
    await t.db.deleteFrom("appointment").execute();
    await insert(booking({ status: "completed" }));
    await expect(insert(booking(sameBay))).rejects.toMatchObject({ code: "23P01" });
  });

  it("statuses outside the built set are refused", async () => {
    await expect(insert(booking({ status: unbuiltStatus("no_show") }))).rejects.toMatchObject({
      code: "23514",
    });
    await expect(insert(booking({ status: unbuiltStatus("requested") }))).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("back-to-back bookings are allowed", async () => {
    await insert(booking());
    await expect(
      insert(
        booking({
          starts_at: "2027-03-01 10:00:00+00",
          ends_at: "2027-03-01 11:00:00+00",
          local_start: "2027-03-01 10:00",
        }),
      ),
    ).resolves.toHaveProperty("id");
  });

  it("bay from another dealership is refused", async () => {
    await expect(insert(booking({ bay_id: ids.otherDealershipBay }))).rejects.toMatchObject({
      code: "23503",
    });
  });

  it("end before start is refused", async () => {
    await expect(
      insert(booking({ starts_at: "2027-03-01 10:00:00+00", ends_at: "2027-03-01 09:00:00+00" })),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("customer from another dealer group cannot be linked", async () => {
    const { id } = await insert(booking());
    await expect(
      t.db
        .insertInto("appointment_party")
        .values({
          appointment_id: id,
          dealer_group_id: ids.group,
          role: "contact",
          customer_id: ids.otherGroupCustomer,
        })
        .execute(),
    ).rejects.toMatchObject({ code: "23503" });
  });
});

describe("staff dealership constraints", () => {
  function link(dealerGroupId: string, dealershipId: string) {
    return t.db
      .insertInto("staff_dealership")
      .values({ dealer_group_id: dealerGroupId, staff_id: ids.staff, dealership_id: dealershipId })
      .execute();
  }

  it("a staff member links to a dealership of the same dealer group", async () => {
    await expect(link(ids.group, ids.otherDealership)).resolves.toHaveLength(1);
  });

  it("linking a staff member to another group's dealership is refused", async () => {
    await expect(link(ids.group, ids.otherGroupDealership)).rejects.toMatchObject({
      code: "23503",
      constraint: "staff_dealership_dealer_group_id_dealership_id_fkey",
    });
    await expect(link(ids.otherGroup, ids.otherGroupDealership)).rejects.toMatchObject({
      code: "23503",
      constraint: "staff_dealership_dealer_group_id_staff_id_fkey",
    });
  });
});
