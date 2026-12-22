import { createHash } from "node:crypto";
import { sql, type Transaction } from "kysely";
import type { Database } from "../db/schema.js";
import { recordLock } from "../http/timing-context.js";
import { metrics, type LockName } from "../telemetry/metrics.js";
import { withSpan } from "../telemetry/spans.js";
import type { Deadline } from "./deadline.js";

export type LockKey = [namespace: number, key: number];

const EMAIL_NAMESPACE = 1;
const PHONE_NAMESPACE = 2;
const VEHICLE_IDENTIFIER_NAMESPACE = 3;
const DEALERSHIP_NAMESPACE = 10;

function keyOf(text: string): number {
  return createHash("sha256").update(text, "utf8").digest().readInt32BE(0);
}

function groupScopedKey(dealerGroupId: string, value: string): number {
  return keyOf(`${dealerGroupId.toLowerCase()}\u0000${value}`);
}

function byNamespaceThenKey(a: LockKey, b: LockKey): number {
  return a[0] - b[0] || a[1] - b[1];
}

export function dealershipLockKey(dealershipId: string): [10, number] {
  return [DEALERSHIP_NAMESPACE, keyOf(dealershipId.toLowerCase())];
}

export function identityLockKeys(args: {
  dealerGroupId: string;
  email: string | null;
  phone: string | null;
  identifiers: Array<{ type: string; normalised: string }>;
}): LockKey[] {
  const keys: LockKey[] = [];
  if (args.email !== null) {
    keys.push([EMAIL_NAMESPACE, groupScopedKey(args.dealerGroupId, args.email)]);
  }
  if (args.phone !== null) {
    keys.push([PHONE_NAMESPACE, groupScopedKey(args.dealerGroupId, args.phone)]);
  }
  for (const identifier of args.identifiers) {
    keys.push([
      VEHICLE_IDENTIFIER_NAMESPACE,
      groupScopedKey(args.dealerGroupId, `${identifier.type}:${identifier.normalised}`),
    ]);
  }
  return keys.sort(byNamespaceThenKey);
}

export function waitForLock<T>(lock: LockName, wait: () => Promise<T>): Promise<T> {
  return withSpan("booking.lock", { lock }, async () => {
    const started = performance.now();
    try {
      return await wait();
    } finally {
      const waitedMs = performance.now() - started;
      recordLock(waitedMs);
      metrics.lockWaitSeconds.record(waitedMs / 1000, { lock });
    }
  });
}

async function takeAdvisoryLock(
  trx: Transaction<Database>,
  [namespace, key]: LockKey,
  deadline: Deadline,
  lock: LockName,
): Promise<void> {
  await deadline.applyTo(trx);
  await waitForLock(lock, () =>
    sql`select pg_advisory_xact_lock(${namespace}, ${key})`.execute(trx),
  );
}

export async function takeIdentityLocks(
  trx: Transaction<Database>,
  keys: LockKey[],
  deadline: Deadline,
): Promise<void> {
  for (const key of keys) {
    await takeAdvisoryLock(trx, key, deadline, "identity");
  }
}

export async function takeDealershipLock(
  trx: Transaction<Database>,
  dealershipId: string,
  deadline: Deadline,
): Promise<void> {
  await takeAdvisoryLock(trx, dealershipLockKey(dealershipId), deadline, "dealership");
}
