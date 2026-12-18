import type { ContactInput, VehicleIdentifierInput } from "@app/contract";
import type { Transaction } from "kysely";
import { writeAudit } from "../audit/audit.js";
import type { Database } from "../db/schema.js";
import { normaliseEmail, normalisePhone } from "./normalise.js";

export type NormalisedIdentifier = VehicleIdentifierInput & { normalised: string };

export type VehicleMatch = { vehicleId: string; created: boolean } | { ambiguous: true };

const CONTACT_FIELDS = ["name", "email", "phone"];

async function oldestCustomerWith(
  trx: Transaction<Database>,
  dealerGroupId: string,
  column: "email_normalised" | "phone_normalised",
  value: string,
): Promise<string | undefined> {
  const row = await trx
    .selectFrom("customer_contact")
    .innerJoin("customer", "customer.id", "customer_contact.customer_id")
    .select("customer.id")
    .where("customer_contact.dealer_group_id", "=", dealerGroupId)
    .where(`customer_contact.${column}`, "=", value)
    .orderBy("customer.created_at")
    .orderBy("customer.id")
    .limit(1)
    .executeTakeFirst();
  return row?.id;
}

export async function findOrCreateCustomer(
  trx: Transaction<Database>,
  args: {
    dealerGroupId: string;
    contact: ContactInput;
    country: string;
    staffId: string;
    requestId: string;
  },
): Promise<{ customerId: string; created: boolean }> {
  const { dealerGroupId, contact } = args;
  const email = contact.email === undefined ? null : normaliseEmail(contact.email);
  const phone = contact.phone === undefined ? null : normalisePhone(contact.phone, args.country);

  const byEmail =
    email === null
      ? undefined
      : await oldestCustomerWith(trx, dealerGroupId, "email_normalised", email);
  if (byEmail !== undefined) return { customerId: byEmail, created: false };
  const byPhone =
    phone === null
      ? undefined
      : await oldestCustomerWith(trx, dealerGroupId, "phone_normalised", phone);
  if (byPhone !== undefined) return { customerId: byPhone, created: false };

  const created = await trx
    .insertInto("customer")
    .values({ dealer_group_id: dealerGroupId })
    .returning("id")
    .executeTakeFirstOrThrow();
  await trx
    .insertInto("customer_contact")
    .values({
      customer_id: created.id,
      dealer_group_id: dealerGroupId,
      name: contact.name,
      email: contact.email ?? null,
      email_normalised: email,
      phone: contact.phone ?? null,
      phone_normalised: phone,
    })
    .execute();
  await writeAudit(trx, {
    dealerGroupId,
    actorStaffId: args.staffId,
    channel: "staff",
    requestId: args.requestId,
    entityType: "customer",
    entityId: created.id,
    action: "customer.created",
    changes: { fields: CONTACT_FIELDS },
    customerIds: [created.id],
  });
  return { customerId: created.id, created: true };
}

export async function findOrCreateVehicle(
  trx: Transaction<Database>,
  args: {
    dealerGroupId: string;
    identifiers: NormalisedIdentifier[];
    staffId: string;
    requestId: string;
  },
): Promise<VehicleMatch> {
  const { dealerGroupId, identifiers } = args;
  const vins = [...new Set(identifiers.filter((i) => i.type === "vin").map((i) => i.normalised))];

  if (vins.length > 0) {
    const matches = await trx
      .selectFrom("vehicle_identifier")
      .select("vehicle_id")
      .distinct()
      .where("dealer_group_id", "=", dealerGroupId)
      .where("type", "=", "vin")
      .where("normalised_value", "in", vins)
      .execute();
    if (matches.length > 1) return { ambiguous: true };
    const [match] = matches;
    if (matches.length === 1) return { vehicleId: match.vehicle_id, created: false };
  }

  const created = await trx
    .insertInto("vehicle")
    .values({ dealer_group_id: dealerGroupId })
    .returning("id")
    .executeTakeFirstOrThrow();
  await trx
    .insertInto("vehicle_identifier")
    .values(
      identifiers.map((i) => ({
        vehicle_id: created.id,
        dealer_group_id: dealerGroupId,
        type: i.type,
        country: i.country ?? null,
        raw_value: i.value,
        normalised_value: i.normalised,
      })),
    )
    .execute();
  await writeAudit(trx, {
    dealerGroupId,
    actorStaffId: args.staffId,
    channel: "staff",
    requestId: args.requestId,
    entityType: "vehicle",
    entityId: created.id,
    action: "vehicle.created",
    changes: { identifierTypes: identifiers.map((i) => i.type) },
    customerIds: [],
  });
  return { vehicleId: created.id, created: true };
}
