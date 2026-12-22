import { sql, type Kysely } from "kysely";
import type { Database } from "../db/schema.js";
import { DeadlineExpired } from "../http/busy.js";

const MIN_TIME_LEFT_MS = 1;

function wholeMilliseconds(ms: number): string {
  return String(Math.max(1, Math.floor(ms)));
}

export class Deadline {
  readonly #clock: () => number;
  readonly #endsAt: number;
  readonly #lockWaitMs: number;

  constructor(clock: () => number, totalMs: number, lockWaitMs: number) {
    this.#clock = clock;
    this.#endsAt = clock() + totalMs;
    this.#lockWaitMs = lockWaitMs;
  }

  remainingMs(): number {
    return this.#endsAt - this.#clock();
  }

  lockTimeoutMs(): number {
    return Math.min(this.#lockWaitMs, this.remainingMs());
  }

  expired(): boolean {
    return this.remainingMs() <= 0;
  }

  async applyTo(trx: Kysely<Database>): Promise<void> {
    const remaining = this.remainingMs();
    if (remaining < MIN_TIME_LEFT_MS) throw new DeadlineExpired();
    const lockTimeout = wholeMilliseconds(Math.min(this.#lockWaitMs, remaining));
    const statementTimeout = wholeMilliseconds(remaining);
    await sql`select set_config('lock_timeout', ${lockTimeout}, true), set_config('statement_timeout', ${statementTimeout}, true)`.execute(
      trx,
    );
  }
}
