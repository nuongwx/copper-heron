import { randomUUID } from "node:crypto";
import type { ContactInput, VehicleIdentifierInput } from "@app/contract";
import { sql, type Transaction } from "kysely";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { writeAudit } from "../../src/audit/audit.js";
import { Deadline } from "../../src/booking/deadline.js";
import { identityLockKeys, takeIdentityLocks } from "../../src/booking/locks.js";
import { findOrCreateCustomer, findOrCreateVehicle } from "../../src/people/find-or-create.js";
import { normaliseEmail, normaliseIdentifier, normalisePhone } from "../../src/people/normalise.js";
import type { Database } from "../../src/db/schema.js";
import { startTestDatabase, stopTestDatabase, type TestDatabase } from "../support/postgres.js";

const COUNTRY = "GB";
const VIN_A = "1HGCM82633A004352";
const VIN_B = "JH4KA7561PC008269";

let t: TestDatabase;

beforeAll(async () => {
  t = await startTestDatabase();
});

afterAll(() => stopTestDatabase(t));

interface Group {
  groupId: string;
  staffId: string;
}

async function newGroup(): Promise<Group> {
  const groupId = randomUUID();
  const staffId = randomUUID();
  await t.owner.db
    .insertInto("dealer_group")
    .values({ id: groupId, name: `Group ${groupId}`, region: "uk" })
    .execute();
  await t.owner.db
    .insertInto("staff_member")
    .values({ id: staffId, dealer_group_id: groupId, display_name: "Riley" })
    .execute();
  return { groupId, staffId };
}

async function customer(group: Group, contact: ContactInput, requestId = randomUUID()) {
  const email = contact.email === undefined ? null : normaliseEmail(contact.email);
  const phone = contact.phone === undefined ? null : normalisePhone(contact.phone, COUNTRY);
  return t.app.db.transaction().execute(async (trx) => {
    const keys = identityLockKeys({ dealerGroupId: group.groupId, email, phone, identifiers: [] });
    await takeIdentityLocks(trx, keys, new Deadline(() => performance.now(), 5000, 2000));
    return findOrCreateCustomer(trx, {
      dealerGroupId: group.groupId,
      contact,
      country: COUNTRY,
      staffId: group.staffId,
      requestId,
    });
  });
}

async function vehicle(group: Group, given: VehicleIdentifierInput[], requestId = randomUUID()) {
  const identifiers = given.map((i) => ({ ...i, normalised: normaliseIdentifier(i.value) }));
  return t.app.db.transaction().execute(async (trx) => {
    const keys = identityLockKeys({
      dealerGroupId: group.groupId,
      email: null,
      phone: null,
      identifiers,
    });
    await takeIdentityLocks(trx, keys, new Deadline(() => performance.now(), 5000, 2000));
    return findOrCreateVehicle(trx, {
      dealerGroupId: group.groupId,
      identifiers,
      staffId: group.staffId,
      requestId,
    });
  });
}

function vehicleIdOf(result: Awaited<ReturnType<typeof vehicle>>): string {
  if ("ambiguous" in result) throw new Error("ambiguous");
  return result.vehicleId;
}

async function customerCount(groupId: string): Promise<number> {
  const row = await t.owner.db
    .selectFrom("customer")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("dealer_group_id", "=", groupId)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function vehicleCount(groupId: string): Promise<number> {
  const row = await t.owner.db
    .selectFrom("vehicle")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("dealer_group_id", "=", groupId)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function contactOf(customerId: string) {
  return t.owner.db
    .selectFrom("customer_contact")
    .select(["name", "email", "email_normalised", "phone", "phone_normalised"])
    .where("customer_id", "=", customerId)
    .executeTakeFirstOrThrow();
}

async function auditOf(groupId: string) {
  const { rows } = await sql<{
    dealer_group_id: string;
    actor_staff_id: string;
    channel: string;
    request_id: string;
    entity_type: string;
    entity_id: string;
    action: string;
    changes: Record<string, unknown>;
    changes_text: string;
    customer_ids: string[];
  }>`
    select dealer_group_id, actor_staff_id, channel, request_id, entity_type, entity_id,
           action, changes, changes::text as changes_text, customer_ids
    from audit_entry
    where dealer_group_id = ${groupId}
    order by id
  `.execute(t.owner.db);
  return rows;
}

async function insertCustomer(
  groupId: string,
  createdAt: string,
  contact: { email?: string; phone?: string },
): Promise<string> {
  const row = await t.owner.db
    .insertInto("customer")
    .values({ dealer_group_id: groupId, created_at: createdAt })
    .returning("id")
    .executeTakeFirstOrThrow();
  await t.owner.db
    .insertInto("customer_contact")
    .values({
      customer_id: row.id,
      dealer_group_id: groupId,
      name: "Seeded",
      email: contact.email ?? null,
      email_normalised: contact.email ?? null,
      phone: contact.phone ?? null,
      phone_normalised: contact.phone ?? null,
    })
    .execute();
  return row.id;
}

describe("transaction-only helpers", () => {
  it("take a transaction, not the pool", () => {
    expectTypeOf(findOrCreateCustomer).parameter(0).toEqualTypeOf<Transaction<Database>>();
    expectTypeOf(findOrCreateVehicle).parameter(0).toEqualTypeOf<Transaction<Database>>();
    expectTypeOf(writeAudit).parameter(0).toEqualTypeOf<Transaction<Database>>();
  });
});

describe("findOrCreateCustomer", () => {
  it("second booking with same email reuses the customer", async () => {
    const group = await newGroup();
    const first = await customer(group, { name: "Ann Example", email: "ann@example.com" });
    const second = await customer(group, { name: "Ann Example", email: "ANN@Example.com " });
    expect(first.created).toBe(true);
    expect(second).toEqual({ customerId: first.customerId, created: false });
    expect(await customerCount(group.groupId)).toBe(1);
  });

  it("phone match used when email absent", async () => {
    const group = await newGroup();
    const first = await customer(group, { name: "Ann Example", phone: "020 7946 0000" });
    const second = await customer(group, { name: "Ann Example", phone: "+44 20 7946 0000" });
    expect(second).toEqual({ customerId: first.customerId, created: false });
    expect(await customerCount(group.groupId)).toBe(1);
  });

  it("unknown email with a known phone matches the phone's customer", async () => {
    const group = await newGroup();
    const first = await customer(group, {
      name: "Ann Example",
      email: "ann@example.com",
      phone: "020 7946 0000",
    });
    const second = await customer(group, {
      name: "Ann Example",
      email: "ann.work@example.com",
      phone: "+44 20 7946 0000",
    });
    expect(second).toEqual({ customerId: first.customerId, created: false });
    expect((await contactOf(first.customerId)).email_normalised).toBe("ann@example.com");
  });

  it("an email match wins over another customer's phone match", async () => {
    const group = await newGroup();
    const byEmail = await customer(group, { name: "Ann", email: "ann@example.com" });
    const byPhone = await customer(group, { name: "Ben", phone: "020 7946 0000" });
    expect(byPhone.customerId).not.toBe(byEmail.customerId);
    const matched = await customer(group, {
      name: "Ann",
      email: "ann@example.com",
      phone: "020 7946 0000",
    });
    expect(matched).toEqual({ customerId: byEmail.customerId, created: false });
  });

  it("stored contact never overwritten", async () => {
    const group = await newGroup();
    const first = await customer(group, { name: "Ann Example", email: "ann@example.com" });
    const before = await contactOf(first.customerId);
    await customer(group, {
      name: "Annie Changed",
      email: "Ann@Example.com",
      phone: "020 7946 0000",
    });
    expect(await contactOf(first.customerId)).toEqual(before);
    expect(before.name).toBe("Ann Example");
  });

  it("several matches pick the oldest customer", async () => {
    const group = await newGroup();
    const newer = await insertCustomer(group.groupId, "2026-06-01T00:00:00Z", {
      email: "ann@example.com",
    });
    const oldest = await insertCustomer(group.groupId, "2025-01-01T00:00:00Z", {
      email: "ann@example.com",
    });
    const middle = await insertCustomer(group.groupId, "2026-01-01T00:00:00Z", {
      email: "ann@example.com",
    });
    expect(new Set([newer, middle]).has(oldest)).toBe(false);
    const matched = await customer(group, { name: "Ann", email: "ann@example.com" });
    expect(matched).toEqual({ customerId: oldest, created: false });

    const phoneNewer = await insertCustomer(group.groupId, "2026-06-01T00:00:00Z", {
      phone: "+442079460001",
    });
    const phoneOldest = await insertCustomer(group.groupId, "2025-01-01T00:00:00Z", {
      phone: "+442079460001",
    });
    expect(phoneNewer).not.toBe(phoneOldest);
    const byPhone = await customer(group, { name: "Ann", phone: "020 7946 0001" });
    expect(byPhone).toEqual({ customerId: phoneOldest, created: false });
  });

  it("matches only inside the dealer group", async () => {
    const here = await newGroup();
    const there = await newGroup();
    const first = await customer(here, { name: "Ann", email: "ann@example.com" });
    const second = await customer(there, { name: "Ann", email: "ann@example.com" });
    expect(second.created).toBe(true);
    expect(second.customerId).not.toBe(first.customerId);
  });

  it("stores the contact as given with its normalised forms", async () => {
    const group = await newGroup();
    const created = await customer(group, {
      name: "Ann Example",
      email: "Ann@Example.com",
      phone: "020 7946 0000",
    });
    expect(await contactOf(created.customerId)).toEqual({
      name: "Ann Example",
      email: "Ann@Example.com",
      email_normalised: "ann@example.com",
      phone: "020 7946 0000",
      phone_normalised: "+442079460000",
    });
  });

  it("customer creation audited without values", async () => {
    const group = await newGroup();
    const requestId = randomUUID();
    const contact = { name: "Ann Example", email: "Ann@Example.com", phone: "020 7946 0000" };
    const created = await customer(group, contact, requestId);
    await customer(group, contact);
    const entries = await auditOf(group.groupId);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({
      dealer_group_id: group.groupId,
      actor_staff_id: group.staffId,
      channel: "staff",
      request_id: requestId,
      entity_type: "customer",
      entity_id: created.customerId,
      action: "customer.created",
      changes: { fields: ["name", "email", "phone"] },
      customer_ids: [created.customerId],
    });
    const text = entry.changes_text.toLowerCase();
    for (const value of [
      "ann example",
      "ann@example.com",
      "020 7946 0000",
      "+442079460000",
      "2079460000",
      "example.com",
    ]) {
      expect(text).not.toContain(value);
    }
  });
});

describe("findOrCreateVehicle", () => {
  it("vin match attaches", async () => {
    const group = await newGroup();
    const first = await vehicle(group, [
      { type: "vin", value: VIN_A },
      { type: "plate", value: "AB12 CDE", country: "GB" },
    ]);
    expect(first).toMatchObject({ created: true });
    const second = await vehicle(group, [
      { type: "vin", value: VIN_A.toLowerCase() },
      { type: "plate", value: "XY99 ZZZ", country: "GB" },
    ]);
    expect(second).toEqual({ vehicleId: vehicleIdOf(first), created: false });
    expect(await vehicleCount(group.groupId)).toBe(1);
    const stored = await t.owner.db
      .selectFrom("vehicle_identifier")
      .select(["type", "normalised_value"])
      .where("vehicle_id", "=", vehicleIdOf(first))
      .orderBy("type")
      .execute();
    expect(stored).toEqual([
      { type: "plate", normalised_value: "AB12CDE" },
      { type: "vin", normalised_value: VIN_A },
    ]);
    expect((await auditOf(group.groupId)).map((e) => e.action)).toEqual(["vehicle.created"]);
  });

  it("a VIN given twice for one vehicle attaches once", async () => {
    const group = await newGroup();
    const first = await vehicle(group, [{ type: "vin", value: VIN_A }]);
    const second = await vehicle(group, [
      { type: "vin", value: VIN_A },
      { type: "vin", value: VIN_A.toLowerCase() },
    ]);
    expect(second).toEqual({ vehicleId: vehicleIdOf(first), created: false });
  });

  it("vehicle creation audited without values", async () => {
    const group = await newGroup();
    const requestId = randomUUID();
    const created = await vehicle(
      group,
      [
        { type: "vin", value: VIN_A },
        { type: "plate", value: "AB12 CDE", country: "GB" },
        { type: "chassis", value: "KDJ125-0001234" },
      ],
      requestId,
    );
    const entries = await auditOf(group.groupId);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({
      dealer_group_id: group.groupId,
      actor_staff_id: group.staffId,
      channel: "staff",
      request_id: requestId,
      entity_type: "vehicle",
      entity_id: vehicleIdOf(created),
      action: "vehicle.created",
      changes: { identifierTypes: ["vin", "plate", "chassis"] },
    });
    const text = entry.changes_text.toUpperCase();
    for (const value of [VIN_A, "AB12 CDE", "AB12CDE", "KDJ125-0001234", "KDJ1250001234", '"GB"']) {
      expect(text).not.toContain(value);
    }
  });

  it("plate-only creates a new vehicle", async () => {
    const group = await newGroup();
    const first = await vehicle(group, [{ type: "plate", value: "AB12 CDE", country: "GB" }]);
    const second = await vehicle(group, [{ type: "plate", value: "AB12CDE", country: "GB" }]);
    expect(first).toMatchObject({ created: true });
    expect(second).toMatchObject({ created: true });
    expect(vehicleIdOf(second)).not.toBe(vehicleIdOf(first));
    expect(await vehicleCount(group.groupId)).toBe(2);
  });

  it("chassis-only creates a new vehicle", async () => {
    const group = await newGroup();
    const first = await vehicle(group, [{ type: "chassis", value: "KDJ125-0001234" }]);
    const second = await vehicle(group, [{ type: "chassis", value: "KDJ125-0001234" }]);
    expect(vehicleIdOf(second)).not.toBe(vehicleIdOf(first));
    expect(await vehicleCount(group.groupId)).toBe(2);
  });

  it("authority-issued and other identifiers never attach", async () => {
    const group = await newGroup();
    const given: VehicleIdentifierInput[] = [
      { type: "authority_issued", value: "RG-4471" },
      { type: "other", value: "FLEET 0042" },
    ];
    const first = await vehicle(group, given);
    const second = await vehicle(group, given);
    expect(vehicleIdOf(second)).not.toBe(vehicleIdOf(first));
  });

  it("a known plate next to a new VIN creates a new vehicle", async () => {
    const group = await newGroup();
    const first = await vehicle(group, [{ type: "plate", value: "AB12CDE", country: "GB" }]);
    const second = await vehicle(group, [
      { type: "vin", value: VIN_A },
      { type: "plate", value: "AB12CDE", country: "GB" },
    ]);
    expect(second).toMatchObject({ created: true });
    expect(vehicleIdOf(second)).not.toBe(vehicleIdOf(first));
  });

  it("stores every given identifier with its raw value, normalised value and country", async () => {
    const group = await newGroup();
    const created = await vehicle(group, [
      { type: "vin", value: VIN_A },
      { type: "plate", value: "ab12 cde", country: "GB" },
    ]);
    const stored = await t.owner.db
      .selectFrom("vehicle_identifier")
      .select(["dealer_group_id", "type", "country", "raw_value", "normalised_value"])
      .where("vehicle_id", "=", vehicleIdOf(created))
      .orderBy("type")
      .execute();
    expect(stored).toEqual([
      {
        dealer_group_id: group.groupId,
        type: "plate",
        country: "GB",
        raw_value: "ab12 cde",
        normalised_value: "AB12CDE",
      },
      {
        dealer_group_id: group.groupId,
        type: "vin",
        country: null,
        raw_value: VIN_A,
        normalised_value: VIN_A,
      },
    ]);
  });

  it("two VINs matching two vehicles is ambiguous", async () => {
    const group = await newGroup();
    await vehicle(group, [{ type: "vin", value: VIN_A }]);
    await vehicle(group, [{ type: "vin", value: VIN_B }]);
    const auditBefore = (await auditOf(group.groupId)).length;
    const result = await vehicle(group, [
      { type: "vin", value: VIN_A },
      { type: "vin", value: VIN_B },
    ]);
    expect(result).toEqual({ ambiguous: true });
    expect(await vehicleCount(group.groupId)).toBe(2);
    expect((await auditOf(group.groupId)).length).toBe(auditBefore);
  });

  it("a VIN in another dealer group does not attach", async () => {
    const here = await newGroup();
    const there = await newGroup();
    const first = await vehicle(here, [{ type: "vin", value: VIN_A }]);
    const second = await vehicle(there, [{ type: "vin", value: VIN_A }]);
    expect(second).toMatchObject({ created: true });
    expect(vehicleIdOf(second)).not.toBe(vehicleIdOf(first));
  });

  it("an identifier of another type with the same text does not attach", async () => {
    const group = await newGroup();
    const storedVin = await vehicle(group, [{ type: "vin", value: VIN_A }]);
    const sameTextOther = await vehicle(group, [{ type: "other", value: VIN_A }]);
    expect(vehicleIdOf(sameTextOther)).not.toBe(vehicleIdOf(storedVin));
  });

  it("a VIN does not attach to a vehicle holding the same text as a chassis number", async () => {
    const group = await newGroup();
    const chassisOnly = await vehicle(group, [{ type: "chassis", value: VIN_B }]);
    const byVin = await vehicle(group, [{ type: "vin", value: VIN_B }]);
    expect(byVin).toMatchObject({ created: true });
    expect(vehicleIdOf(byVin)).not.toBe(vehicleIdOf(chassisOnly));
  });
});
