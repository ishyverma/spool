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
