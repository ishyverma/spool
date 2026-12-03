import type { Queryable } from "../../src/store/transaction.js";

/** Sleeping runs on a queue of their own; negative seconds means the wake time has passed. */
export async function seedSleepers(
  sql: Queryable,
  queue: string,
  count: number,
  secondsLeft: number,
): Promise<void> {
  await sql`
    WITH parked AS (
      INSERT INTO runs (id, tenant_id, workflow, status, input)
      SELECT uuidv7(), 't', 'w', 'sleeping', '{}'::jsonb FROM generate_series(1, ${count})
      RETURNING id
    )
    INSERT INTO waits (run_id, seq, tenant_id, queue, workflow, kind, wake_at)
    SELECT id, 0, 't', ${queue}, 'w', 'sleep', now() + make_interval(secs => ${secondsLeft})
    FROM parked`;
}

export async function sleeperState(sql: Queryable, queue: string) {
  const [row] = await sql<{ waiting: number; tasks: number; distinctRuns: number }[]>`
    SELECT (SELECT count(*) FROM waits WHERE queue = ${queue})::int AS waiting,
           (SELECT count(*) FROM tasks WHERE queue = ${queue})::int AS tasks,
           (SELECT count(DISTINCT run_id) FROM tasks WHERE queue = ${queue})::int AS "distinctRuns"`;
  return row ?? { waiting: -1, tasks: -1, distinctRuns: -1 };
}

export async function queuedRuns(sql: Queryable, queue: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM runs r JOIN tasks t ON t.run_id = r.id
    WHERE t.queue = ${queue} AND r.status = 'queued'`;
  return row?.count ?? -1;
}
