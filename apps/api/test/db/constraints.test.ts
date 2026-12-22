import { randomUUID } from "node:crypto";
import { sql, type Insertable } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  AppointmentStatus,
  AppointmentTable,
  BlockedTimeTable,
  VehicleIdentifierType,
} from "../../src/db/schema.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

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
  otherDealershipTechnician: randomUUID(),
  vehicle: randomUUID(),
  secondVehicle: randomUUID(),
  staff: randomUUID(),
  otherGroupStaff: randomUUID(),
  customer: randomUUID(),
  otherGroupCustomer: randomUUID(),
};

async function insertFixtures(): Promise<void> {
  const { db } = t.owner;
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
      {
        id: ids.otherDealershipTechnician,
        dealership_id: ids.otherDealership,
        display_name: "Chi",
      },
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
    .values([
      { id: ids.staff, dealer_group_id: ids.group, display_name: "Riley" },
      { id: ids.otherGroupStaff, dealer_group_id: ids.otherGroup, display_name: "Linh" },
    ])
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
  return t.owner.db.insertInto("appointment").values(row).returning("id").executeTakeFirstOrThrow();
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

afterAll(() => stopTestDatabase(t));

beforeEach(async () => {
  await t.owner.db.deleteFrom("audit_entry").execute();
  await t.owner.db.deleteFrom("appointment_vehicle_copy").execute();
  await t.owner.db.deleteFrom("appointment_cancellation").execute();
  await t.owner.db.deleteFrom("blocked_time").execute();
  await t.owner.db.deleteFrom("appointment_party").execute();
  await t.owner.db.deleteFrom("appointment").execute();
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
    await t.owner.db.deleteFrom("appointment").execute();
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
      t.owner.db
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
    return t.owner.db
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

describe("staff references stay inside the dealer group", () => {
  function cancel(appointmentId: string, dealerGroupId: string, staffId: string) {
    return t.owner.db
      .insertInto("appointment_cancellation")
      .values({
        appointment_id: appointmentId,
        dealer_group_id: dealerGroupId,
        reason: "customer asked",
        cancelled_by_staff_id: staffId,
        cancelled_at: "2027-03-01 08:00:00+00",
      })
      .execute();
  }

  function audit(dealerGroupId: string, actorStaffId: string) {
    return t.owner.db
      .insertInto("audit_entry")
      .values({
        dealer_group_id: dealerGroupId,
        actor_staff_id: actorStaffId,
        channel: "staff",
        request_id: "req-1",
        entity_type: "appointment",
        entity_id: randomUUID(),
        action: "create",
        changes: JSON.stringify({}),
      })
      .execute();
  }

  it("a creator from another dealer group is refused", async () => {
    await expect(
      insert(booking({ created_by_staff_id: ids.otherGroupStaff })),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "appointment_dealer_group_id_created_by_staff_id_fkey",
    });
    await expect(insert(booking())).resolves.toHaveProperty("id");
  });

  it("a canceller from another dealer group is refused", async () => {
    const { id } = await insert(booking({ status: "cancelled" }));
    await expect(cancel(id, ids.group, ids.otherGroupStaff)).rejects.toMatchObject({
      code: "23503",
      constraint: "appointment_cancellation_dealer_group_id_cancelled_by_staf_fkey",
    });
    await expect(cancel(id, ids.otherGroup, ids.otherGroupStaff)).rejects.toMatchObject({
      code: "23503",
      constraint: "appointment_cancellation_dealer_group_id_appointment_id_fkey",
    });
    await expect(cancel(id, ids.group, ids.staff)).resolves.toHaveLength(1);
  });

  it("an audit actor from another dealer group is refused", async () => {
    await expect(audit(ids.group, ids.otherGroupStaff)).rejects.toMatchObject({
      code: "23503",
      constraint: "audit_entry_dealer_group_id_actor_staff_id_fkey",
    });
    await expect(audit(ids.otherGroup, ids.otherGroupStaff)).resolves.toHaveLength(1);
  });

  it("an audit entry needs a dealer group", async () => {
    const { rows } = await sql<{ is_nullable: string }>`
      select is_nullable from information_schema.columns
      where table_name = 'audit_entry' and column_name = 'dealer_group_id'
    `.execute(t.owner.db);
    expect(rows).toEqual([{ is_nullable: "NO" }]);
    const constraints = await sql<{ name: string }>`
      select conname as name from pg_constraint
      where conrelid = 'audit_entry'::regclass and confrelid = 'dealer_group'::regclass
    `.execute(t.owner.db);
    expect(constraints.rows).toEqual([{ name: "audit_entry_dealer_group_id_fkey" }]);
  });
});

describe("blocked time constraints", () => {
  function block(row: Partial<Insertable<BlockedTimeTable>>) {
    return t.owner.db
      .insertInto("blocked_time")
      .values({
        dealership_id: ids.dealership,
        kind: "closure",
        starts_at: "2027-03-01 09:00:00+00",
        ends_at: "2027-03-01 10:00:00+00",
        ...row,
      })
      .execute();
  }

  it("each kind names only its own target", async () => {
    const technician_id = ids.technician;
    const bay_id = ids.bay;
    const wrongTargets: Partial<Insertable<BlockedTimeTable>>[] = [
      { kind: "technician_absence" },
      { kind: "technician_absence", bay_id },
      { kind: "technician_absence", technician_id, bay_id },
      { kind: "bay_outage" },
      { kind: "bay_outage", technician_id },
      { kind: "bay_outage", technician_id, bay_id },
      { kind: "closure", technician_id },
      { kind: "closure", bay_id },
    ];
    for (const row of wrongTargets) {
      await expect(block(row), JSON.stringify(row)).rejects.toMatchObject({ code: "23514" });
    }
    await expect(block({ kind: "technician_absence", technician_id })).resolves.toHaveLength(1);
    await expect(block({ kind: "bay_outage", bay_id })).resolves.toHaveLength(1);
    await expect(block({ kind: "closure" })).resolves.toHaveLength(1);
  });

  it("a technician of another dealership is refused", async () => {
    await expect(
      block({ kind: "technician_absence", technician_id: ids.otherDealershipTechnician }),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "blocked_time_dealership_id_technician_id_fkey",
    });
  });

  it("a bay of another dealership is refused", async () => {
    await expect(
      block({ kind: "bay_outage", bay_id: ids.otherDealershipBay }),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "blocked_time_dealership_id_bay_id_fkey",
    });
  });
});

describe("people and vehicle constraints", () => {
  it("a contact for another dealer group's customer is refused", async () => {
    const contact = (dealerGroupId: string) =>
      t.owner.db
        .insertInto("customer_contact")
        .values({
          customer_id: ids.customer,
          dealer_group_id: dealerGroupId,
          name: "Ann",
          email: null,
          email_normalised: null,
          phone: null,
          phone_normalised: null,
        })
        .execute();
    await expect(contact(ids.otherGroup)).rejects.toMatchObject({
      code: "23503",
      constraint: "customer_contact_dealer_group_id_customer_id_fkey",
    });
    await expect(contact(ids.group)).resolves.toHaveLength(1);
  });

  it("an identifier for another dealer group's vehicle is refused", async () => {
    const identifier = (dealerGroupId: string) =>
      t.owner.db
        .insertInto("vehicle_identifier")
        .values({
          vehicle_id: ids.vehicle,
          dealer_group_id: dealerGroupId,
          type: "plate",
          country: "GB",
          raw_value: "AB12 CDE",
          normalised_value: "AB12CDE",
        })
        .execute();
    await expect(identifier(ids.otherGroup)).rejects.toMatchObject({
      code: "23503",
      constraint: "vehicle_identifier_dealer_group_id_vehicle_id_fkey",
    });
    await expect(identifier(ids.group)).resolves.toHaveLength(1);
  });
});

describe("range checks", () => {
  it("opening hours close after they open", async () => {
    for (const closes of ["08:00", "07:59"]) {
      await expect(
        t.owner.db
          .insertInto("opening_hours")
          .values({ dealership_id: ids.dealership, iso_weekday: 1, opens: "08:00", closes })
          .execute(),
      ).rejects.toMatchObject({ code: "23514", constraint: "opening_hours_check" });
    }
  });

  it("a shift ends after it starts", async () => {
    for (const ends of ["09:00", "08:59"]) {
      await expect(
        t.owner.db
          .insertInto("technician_shift")
          .values({ technician_id: ids.technician, iso_weekday: 1, starts: "09:00", ends })
          .execute(),
      ).rejects.toMatchObject({ code: "23514", constraint: "technician_shift_check" });
    }
  });

  it("service_type duration_minutes is positive", async () => {
    for (const durationMinutes of [0, -15]) {
      await expect(
        t.owner.db
          .insertInto("service_type")
          .values({
            code: `zero-${String(durationMinutes)}`,
            name: "Nothing",
            duration_minutes: durationMinutes,
            bay_type_id: ids.bayType,
            skill_id: ids.skill,
          })
          .execute(),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "service_type_duration_minutes_check",
      });
    }
  });

  it("a qualification ends on or after it starts", async () => {
    const qualify = (validTo: string) =>
      t.owner.db
        .insertInto("qualification")
        .values({
          technician_id: ids.technician,
          skill_id: ids.skill,
          valid_from: "2026-01-02",
          valid_to: validTo,
        })
        .execute();
    await expect(qualify("2026-01-01")).rejects.toMatchObject({
      code: "23514",
      constraint: "qualification_check",
    });
    await expect(qualify("2026-01-02")).resolves.toHaveLength(1);
  });

  it("a dealership's slot length and horizon are positive", async () => {
    const dealership = (slotMinutes: number, horizonDays: number) =>
      t.owner.db
        .insertInto("dealership")
        .values({
          dealer_group_id: ids.group,
          name: "West",
          time_zone: "Europe/London",
          country_code: "GB",
          slot_minutes: slotMinutes,
          horizon_days: horizonDays,
        })
        .execute();
    await expect(dealership(0, 60)).rejects.toMatchObject({
      code: "23514",
      constraint: "dealership_slot_minutes_check",
    });
    await expect(dealership(15, 0)).rejects.toMatchObject({
      code: "23514",
      constraint: "dealership_horizon_days_check",
    });
  });
});

describe("vehicle copy constraints", () => {
  it("a copied identifier type outside the identifier types is refused", async () => {
    const { id } = await insert(booking());
    const copy = (position: number, type: string) =>
      t.owner.db
        .insertInto("appointment_vehicle_copy")
        .values({
          appointment_id: id,
          position,
          type: type as VehicleIdentifierType,
          country: null,
          raw_value: "AB12 CDE",
        })
        .execute();
    await expect(copy(1, "passport")).rejects.toMatchObject({
      code: "23514",
      constraint: "appointment_vehicle_copy_type_check",
    });
    await expect(copy(1, "plate")).resolves.toHaveLength(1);
  });
});

describe("indexes", () => {
  it("blocked time is indexed by dealership, then end, then start", async () => {
    const { rows } = await sql<Record<string, unknown>>`
      select am.amname as method, i.indisvalid as valid, i.indpred is null as covers_every_row,
        array(
          select a.attname::text
          from unnest(i.indkey) with ordinality as k (attnum, position)
          join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
          order by k.position
        ) as columns
      from pg_index i
      join pg_class c on c.oid = i.indexrelid
      join pg_am am on am.oid = c.relam
      where i.indrelid = 'blocked_time'::regclass and not i.indisprimary
    `.execute(t.owner.db);
    expect(rows).toEqual([
      {
        method: "btree",
        valid: true,
        covers_every_row: true,
        columns: ["dealership_id", "ends_at", "starts_at"],
      },
    ]);
  });
});
