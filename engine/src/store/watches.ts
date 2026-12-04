import type { Queryable } from "./transaction.js";

/**
 * Marks runs as followed live through this engine until `ttlMs` from now (on the database
 * clock), adding or renewing one row per run. Plan: primary-key upserts.
 */
export async function renewWatches(
  sql: Queryable,
  engineId: string,
  runIds: readonly string[],
  ttlMs: number,
): Promise<void> {
  if (runIds.length === 0) return;
  await sql`
    INSERT INTO run_watches (run_id, engine_id, expires_at)
    SELECT id, ${engineId}, now() + make_interval(secs => ${ttlMs / 1000})
    FROM unnest(${[...runIds]}::uuid[]) AS id
    ON CONFLICT (run_id, engine_id) DO UPDATE SET expires_at = excluded.expires_at`;
}

/** This engine no longer follows the run. Plan: primary-key delete. */
export async function removeWatch(sql: Queryable, engineId: string, runId: string): Promise<void> {
  await sql`DELETE FROM run_watches WHERE run_id = ${runId} AND engine_id = ${engineId}`;
}

/**
 * Runs any engine follows now. Plan: Index Scan on run_watches_expiry; the table holds a
 * row per followed run per engine, a few thousand at most.
 */
export async function watchedRuns(sql: Queryable): Promise<string[]> {
  const rows = await sql<{ runId: string }[]>`
    SELECT DISTINCT run_id AS "runId" FROM run_watches WHERE expires_at > now()`;
  return rows.map((row) => row.runId);
}

/** Removes watches that expired a minute ago or more: engines that died or lost their way. */
export async function deleteExpiredWatches(sql: Queryable): Promise<void> {
  await sql`DELETE FROM run_watches WHERE expires_at < now() - interval '1 minute'`;
}
