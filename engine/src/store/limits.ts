import type { Queryable } from "./transaction.js";

/**
 * Sets the most runs with `key` that may run at once (F10), replacing any earlier limit.
 * Applies to claims that start after it commits; runs already running are not stopped, so
 * a lowered limit takes effect as they finish.
 */
export async function setConcurrencyLimit(
  sql: Queryable,
  key: string,
  maxRunning: number,
): Promise<void> {
  await sql`
    INSERT INTO concurrency_slots (key, max_running) VALUES (${key}, ${maxRunning})
    ON CONFLICT (key) DO UPDATE SET max_running = excluded.max_running`;
}

/** Removes a key's limit; returns false when it had none. */
export async function deleteConcurrencyLimit(sql: Queryable, key: string): Promise<boolean> {
  const rows = await sql`DELETE FROM concurrency_slots WHERE key = ${key}`;
  return rows.count === 1;
}

/**
 * Sets a key's token bucket (F11): `capacity` tokens at most, refilled at `refillPerSec`. A
 * new bucket starts full; a changed one keeps its tokens, at most the new capacity, so
 * reservations already made still count.
 */
export async function setRateLimit(
  sql: Queryable,
  key: string,
  capacity: number,
  refillPerSec: number,
): Promise<void> {
  await sql`
    INSERT INTO rate_buckets (key, capacity, refill_per_sec, tokens, updated_at)
    VALUES (${key}, ${capacity}, ${refillPerSec}, ${capacity}, now())
    ON CONFLICT (key) DO UPDATE
    SET capacity = excluded.capacity,
        refill_per_sec = excluded.refill_per_sec,
        tokens = least(rate_buckets.tokens, excluded.capacity)`;
}

/** Removes a key's bucket; returns false when it had none. */
export async function deleteRateLimit(sql: Queryable, key: string): Promise<boolean> {
  const rows = await sql`DELETE FROM rate_buckets WHERE key = ${key}`;
  return rows.count === 1;
}

/**
 * Takes `cost` tokens from a key's bucket and returns how long, in milliseconds, until
 * they are due: 0 when the bucket had them. The bucket first refills for the time since
 * it was last used, then may go below zero; that deficit is a reservation, and the
 * returned wait is how long the refill takes to cover it, so callers that must wait are
 * given distinct times in the order they asked (D104). A key without a bucket is not
 * limited. The row lock serialises takers of one key until the caller's transaction ends.
 *
 * Elapsed time never counts below zero: a transaction that began earlier but takes its
 * token later must not roll the bucket's clock back.
 *
 * Plan: primary-key lookup on rate_buckets.
 */
export async function takeTokens(sql: Queryable, key: string, cost: number): Promise<number> {
  const [row] = await sql<{ waitMs: number }[]>`
    UPDATE rate_buckets
    SET tokens = least(capacity::numeric,
                       tokens + refill_per_sec * greatest(0, extract(epoch FROM now() - updated_at)))
                 - ${cost},
        updated_at = greatest(updated_at, now())
    WHERE key = ${key}
    RETURNING CASE WHEN tokens >= 0 THEN 0
                   ELSE ceil(-tokens / refill_per_sec * 1000) END::float8 AS "waitMs"`;
  return row?.waitMs ?? 0;
}
