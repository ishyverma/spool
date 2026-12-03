import { statusesThatCanBecome } from "../domain/run-status.js";
import type { Queryable } from "./transaction.js";

export interface NewSleep {
  readonly runId: string;
  /** The sleep's step position. */
  readonly seq: number;
  readonly tenantId: string;
  /** Where the run's task goes when it wakes. */
  readonly queue: string;
  readonly workflow: string;
  readonly durationMs: number;
}

/**
 * Parks a run until `durationMs` from now on the database clock (invariant 7), so engines
 * with skewed clocks agree on when it wakes. The primary key keeps one wait per run.
 */
export async function insertSleep(tx: Queryable, sleep: NewSleep): Promise<void> {
  await tx`
    INSERT INTO waits (run_id, seq, tenant_id, queue, workflow, kind, wake_at)
    VALUES (${sleep.runId}, ${sleep.seq}, ${sleep.tenantId}, ${sleep.queue}, ${sleep.workflow},
            'sleep', now() + make_interval(secs => ${sleep.durationMs / 1000}))`;
}

/**
 * Wakes sleeping runs whose time has come, in one statement: removes the wait, moves the run
 * back to queued and gives it a new task, so a run is never left awake without a task or
 * queued twice. Safe to run from every engine at once: SKIP LOCKED gives each due wait to
 * one waker. A run that is no longer sleeping (cancelled, later) loses its wait and gets no
 * task. Returns the woken run ids.
 *
 * Plan: Index Scan on waits_wake in wake order with kind as a filter, stopping at the limit,
 * then primary-key deletes on waits, primary-key updates on runs and a hash join of the two
 * batches (docs/QUERY_PLANS.md).
 */
export async function wakeSleepers(sql: Queryable, limit: number): Promise<string[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  const rows = await sql<{ runId: string }[]>`
    WITH due AS (
      DELETE FROM waits w
      WHERE w.run_id = ANY(ARRAY(
        SELECT run_id FROM waits
        WHERE kind = 'sleep' AND wake_at <= now()
        ORDER BY wake_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ))
      RETURNING w.run_id, w.tenant_id, w.queue, w.workflow
    ),
    requeued AS (
      UPDATE runs r
      SET status = 'queued', updated_at = now()
      FROM due
      WHERE r.id = due.run_id AND r.status = ANY(${statusesThatCanBecome("queued")}::text[])
      RETURNING r.id
    )
    INSERT INTO tasks (run_id, queue, tenant_id, workflow)
    SELECT due.run_id, due.queue, due.tenant_id, due.workflow
    FROM due JOIN requeued ON requeued.id = due.run_id
    RETURNING run_id AS "runId"`;
  return rows.map((row) => row.runId);
}
