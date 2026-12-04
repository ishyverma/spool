import type { JsonValue } from "../domain/json.js";
import { statusesThatCanBecome } from "../domain/run-status.js";
import { jsonb } from "./json.js";
import type { Queryable } from "./transaction.js";

interface ParkedRun {
  readonly runId: string;
  /** The position of the sleep or wait step. */
  readonly seq: number;
  readonly tenantId: string;
  /** Where the run's task goes when it wakes. */
  readonly queue: string;
  readonly workflow: string;
}

export interface NewSleep extends ParkedRun {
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

export interface NewEventWait extends ParkedRun {
  /** The journal name the wait's step is recorded under when it ends. */
  readonly stepName: string;
  readonly eventName: string;
  readonly match: JsonValue;
  readonly timeoutMs: number;
}

/** Parks a run until a matching event arrives or the timeout passes on the database clock. */
export async function insertEventWait(tx: Queryable, wait: NewEventWait): Promise<void> {
  await tx`
    INSERT INTO waits (run_id, seq, tenant_id, queue, workflow, step_name, kind, wake_at,
                       event_name, match)
    VALUES (${wait.runId}, ${wait.seq}, ${wait.tenantId}, ${wait.queue}, ${wait.workflow},
            ${wait.stepName}, 'event', now() + make_interval(secs => ${wait.timeoutMs / 1000}),
            ${wait.eventName}, ${jsonb(wait.match)}::text::jsonb)`;
}

/**
 * Wakes parked runs whose time has come, in one statement: removes the wait, moves the run
 * back to queued and gives it a new task, so a run is never left awake without a task or
 * queued twice. A sleep simply ends; an event wait that reaches its timeout is recorded as
 * its step with a null output, which ctx.waitForEvent returns on replay. Safe to run from
 * every engine at once: SKIP LOCKED gives each due wait to one waker, and an event that
 * ends the same wait first leaves nothing to delete. A run that is no longer parked
 * (cancelled, later) loses its wait and gets no task. Returns the woken run ids.
 *
 * Plan: Index Scan on waits_wake in wake order, stopping at the limit, then primary-key
 * deletes on waits, primary-key updates on runs and a hash join of the batches
 * (docs/QUERY_PLANS.md).
 */
export async function wakeDueWaits(sql: Queryable, limit: number): Promise<string[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  const rows = await sql<{ runId: string }[]>`
    WITH due AS (
      DELETE FROM waits w
      WHERE w.run_id = ANY(ARRAY(
        SELECT run_id FROM waits
        WHERE wake_at <= now()
        ORDER BY wake_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ))
      RETURNING w.run_id, w.seq, w.kind, w.step_name, w.tenant_id, w.queue, w.workflow
    ),
    requeued AS (
      UPDATE runs r
      SET status = 'queued', updated_at = now()
      FROM due
      WHERE r.id = due.run_id AND r.status = ANY(${statusesThatCanBecome("queued")}::text[])
      RETURNING r.id, r.concurrency_key
    ),
    timed_out AS (
      INSERT INTO steps (run_id, seq, name, kind, status, output, attempts, started_at, finished_at)
      SELECT due.run_id, due.seq, due.step_name, 'wait_event', 'succeeded', 'null'::jsonb, 1,
             now(), now()
      FROM due JOIN requeued ON requeued.id = due.run_id
      WHERE due.kind = 'event'
    )
    INSERT INTO tasks (run_id, queue, tenant_id, workflow, concurrency_key)
    SELECT due.run_id, due.queue, due.tenant_id, due.workflow, requeued.concurrency_key
    FROM due JOIN requeued ON requeued.id = due.run_id
    RETURNING run_id AS "runId"`;
  return rows.map((row) => row.runId);
}

/** Deletes a run's sleep or event wait, if it has one. Plan: primary-key lookup on waits. */
export async function deleteRunWait(tx: Queryable, runId: string): Promise<void> {
  await tx`DELETE FROM waits WHERE run_id = ${runId}`;
}
