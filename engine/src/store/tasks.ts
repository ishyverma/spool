import { statusesThatCanBecome } from "../domain/run-status.js";
import type { Queryable } from "./transaction.js";

/** One round trip claims at most this many tasks. */
export const MAX_CLAIM_BATCH = 1000;

export interface ClaimRequest {
  readonly queue: string;
  /** Workflows the claiming worker can run. */
  readonly workflows: readonly string[];
  readonly owner: string;
  /** At most the claimer's free slots, so nothing is claimed that cannot start. */
  readonly limit: number;
  readonly leaseMs: number;
  /**
   * The round-robin position: the tenant served last, so this claim starts with the next
   * one. Omitted or empty, it starts with the first tenant.
   */
  readonly after?: string;
}

export interface ClaimedTask {
  readonly id: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly workflow: string;
  /** Fencing token: a completion must present it. */
  readonly attempt: number;
}

export interface ClaimResult {
  /** In turn order: every tenant's first task, then every tenant's second, and so on. */
  readonly tasks: ClaimedTask[];
  /** Where the next claim should start: the last tenant this one looked at. */
  readonly lastTenant: string;
  /**
   * True when the claim looked at every tenant with queued work. An empty claim that saw
   * every tenant means there is nothing to claim; one that did not may be retried at once.
   */
  readonly sawEveryTenant: boolean;
}

/**
 * Leases runnable tasks to `owner`, taking turns across tenants (F12, D101), so one
 * tenant's backlog of any depth cannot starve the others. Expiry uses the database clock,
 * so engine clock skew cannot shorten or extend a lease.
 *
 * The claim visits up to `limit` tenants that have queued tasks, in tenant order starting
 * after `after` and wrapping around, then takes up to ⌈limit / tenants⌉ tasks from each,
 * highest priority then oldest first, and returns them in turns. Its cost follows the
 * claim's size, not the depth of any backlog or the number of tenants.
 *
 * Plan: a recursive skip scan finds each next tenant with one Index Only Scan step on
 * tasks_fair (queue, tenant_id, ...), fenced with OFFSET 0 so each probe runs once; each
 * tenant's tasks come from an Index Scan on tasks_fair with run_after as an index
 * condition, then LockRows; the UPDATE finds the picked rows by primary key, because
 * joining a CTE made the planner seq-scan the table (docs/QUERY_PLANS.md). Concurrent
 * claimers skip each other's locked rows instead of waiting.
 */
export async function claimTasks(sql: Queryable, request: ClaimRequest): Promise<ClaimResult> {
  const { queue, workflows, owner, limit, leaseMs } = request;
  const after = request.after ?? "";
  checkBatch(limit);
  if (!Number.isInteger(leaseMs) || leaseMs < 1) {
    throw new RangeError("leaseMs must be a positive integer");
  }
  if (workflows.length === 0) throw new RangeError("workflows must not be empty");
  if (owner.length === 0) throw new RangeError("owner must not be empty");

  // A probe that wraps past the end starts again at the first tenant, and the ring stops
  // before it reaches a tenant it already visited (one after `after`). It looks one tenant
  // further than it claims from, which tells whether it saw them all.
  const [row] = await sql<{ tasks: ClaimedTask[]; lastTenant: string; visited: number }[]>`
    WITH RECURSIVE ring(tenant_id, wrapped, n) AS (
      SELECT ${after}::text, false, 0
      UNION ALL
      SELECT next.tenant_id, next.wrapped, r.n + 1
      FROM ring r
      CROSS JOIN LATERAL (
        SELECT coalesce(probe.tenant_id, CASE WHEN NOT r.wrapped THEN (
                 SELECT tenant_id FROM tasks
                 WHERE queue = ${queue} AND lease_owner IS NULL
                 ORDER BY tenant_id LIMIT 1) END) AS tenant_id,
               r.wrapped OR probe.tenant_id IS NULL AS wrapped
        FROM (
          SELECT (SELECT tenant_id FROM tasks
                  WHERE queue = ${queue} AND lease_owner IS NULL AND tenant_id > r.tenant_id
                  ORDER BY tenant_id LIMIT 1) AS tenant_id
          OFFSET 0
        ) probe
        OFFSET 0
      ) next
      WHERE r.n <= ${limit}
        AND next.tenant_id IS NOT NULL
        AND NOT (next.wrapped AND next.tenant_id > ${after}::text)
    ),
    picked AS (
      SELECT p.id, r.n, p.turn
      FROM ring r
      CROSS JOIN LATERAL (
        SELECT id, row_number() OVER () AS turn
        FROM (
          SELECT id FROM tasks
          WHERE queue = ${queue}
            AND tenant_id = r.tenant_id
            AND lease_owner IS NULL
            AND run_after <= now()
            AND workflow = ANY(${[...workflows]}::text[])
          ORDER BY priority DESC, run_after
          LIMIT (SELECT ceil(${limit}::numeric / count(*))::int
                 FROM ring WHERE n BETWEEN 1 AND ${limit})
          FOR UPDATE SKIP LOCKED
        ) mine
      ) p
      WHERE r.n BETWEEN 1 AND ${limit}
    ),
    chosen AS (
      SELECT id, n, turn FROM picked ORDER BY turn, n LIMIT ${limit}
    ),
    claimed AS (
      UPDATE tasks t
      SET lease_owner = ${owner},
          lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}),
          attempt = t.attempt + 1
      WHERE t.id = ANY(ARRAY(SELECT id FROM chosen))
      RETURNING t.id, t.run_id, t.tenant_id, t.workflow, t.attempt
    )
    SELECT
      coalesce((
        SELECT json_agg(json_build_object(
                 'id', c.id::text, 'runId', c.run_id, 'tenantId', c.tenant_id,
                 'workflow', c.workflow, 'attempt', c.attempt)
               ORDER BY ch.turn, ch.n)
        FROM claimed c JOIN chosen ch ON ch.id = c.id
      ), '[]'::json) AS tasks,
      (SELECT tenant_id FROM ring WHERE n <= ${limit} ORDER BY n DESC LIMIT 1) AS "lastTenant",
      (SELECT count(*)::int FROM ring WHERE n > 0) AS visited`;
  if (row === undefined) throw new Error("the claim returned no row");
  return {
    tasks: row.tasks,
    lastTenant: row.lastTenant,
    // The ring found a tenant beyond the ones it claimed from only if one was left unseen.
    sawEveryTenant: row.visited <= limit,
  };
}

function checkBatch(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CLAIM_BATCH) {
    throw new RangeError(`limit must be an integer from 1 to ${String(MAX_CLAIM_BATCH)}`);
  }
}

/**
 * Returns tasks whose lease has expired to the queue and counts the expiry. Safe to run
 * from every engine at once: SKIP LOCKED gives each expired row to one reaper, and the
 * locking read re-checks the expiry, so a heartbeat that committed first wins.
 *
 * With `maxExpiries`, a task whose expiry would reach it is left for failExhaustedLeases;
 * without it (tests of the release itself) every expired lease is released. The cap is
 * compared against the bare column (`lease_expiries < cap - 1`, not `lease_expiries + 1 <
 * cap`) so the planner can use its statistics: written the other way, it guessed, switched
 * to a bitmap scan of every expired lease plus a sort, and took 2-6x longer.
 *
 * Plan: Index Scan on tasks_leases in expiry order, stopping at the limit, then
 * primary-key lookups. Returns the released ids.
 */
export async function releaseExpiredLeases(
  sql: Queryable,
  limit: number,
  maxExpiries?: number,
): Promise<string[]> {
  checkBatch(limit);
  const cap = maxExpiries ?? null;
  const rows = await sql<{ id: string }[]>`
    UPDATE tasks t
    SET lease_owner = NULL, lease_expires_at = NULL, lease_expiries = t.lease_expiries + 1
    WHERE t.id = ANY(ARRAY(
      SELECT id FROM tasks
      WHERE lease_owner IS NOT NULL AND lease_expires_at <= now()
        AND (${cap}::int IS NULL OR lease_expiries < ${cap}::int - 1)
      ORDER BY lease_expires_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ))
    RETURNING t.id::text AS id`;
  return rows.map((row) => row.id);
}

/**
 * The lease-expiry cap (D9): a task whose lease expires for the `maxExpiries`-th time in a
 * row without a step recorded is not returned to the queue. Its run moves to failed, in the
 * same statement, so a step that kills every worker that runs it cannot loop forever.
 * Concurrency is as for releaseExpiredLeases. Returns the failed run ids.
 *
 * Plan: Bitmap Index Scan on tasks_leases with the cap as a filter (few rows match, so the
 * planner reads every expired lease and sorts the matches), primary-key deletes, then a
 * nested loop of primary-key updates on runs.
 */
export async function failExhaustedLeases(
  sql: Queryable,
  limit: number,
  maxExpiries: number,
): Promise<string[]> {
  checkBatch(limit);
  const rows = await sql<{ id: string }[]>`
    WITH exhausted AS (
      DELETE FROM tasks t
      WHERE t.id = ANY(ARRAY(
        SELECT id FROM tasks
        WHERE lease_owner IS NOT NULL AND lease_expires_at <= now()
          AND lease_expiries >= ${maxExpiries}::int - 1
        ORDER BY lease_expires_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ))
      RETURNING t.run_id, t.lease_expiries + 1 AS expiries
    )
    UPDATE runs r
    SET status = 'failed',
        error = jsonb_build_object(
          'reason', 'lease_expired',
          'leaseExpiries', e.expiries,
          'message', 'the lease expired ' || e.expiries || ' times in a row without a step being recorded: the workers running it keep dying or stalling'),
        updated_at = now()
    FROM exhausted e
    WHERE r.id = e.run_id AND r.status = ANY(${statusesThatCanBecome("failed")}::text[])
    RETURNING r.id`;
  return rows.map((row) => row.id);
}

export interface NewTask {
  readonly runId: string;
  readonly queue: string;
  readonly tenantId: string;
  readonly workflow: string;
}

/** Makes a run claimable now. The unique run_id keeps it to one task per run. */
export async function insertTask(tx: Queryable, task: NewTask): Promise<void> {
  await tx`
    INSERT INTO tasks (run_id, queue, tenant_id, workflow)
    VALUES (${task.runId}, ${task.queue}, ${task.tenantId}, ${task.workflow})`;
}

/**
 * Tasks queued or leased. A plain count is fine because tasks holds only active runs;
 * the queue depth loop runs it about once a second, not per request.
 */
export async function countTasks(sql: Queryable): Promise<number> {
  const [row] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM tasks`;
  return row?.count ?? 0;
}

/**
 * Tasks queued or leased per tenant, for admission once the queue is full (D102). A full
 * scan like countTasks, run only while the queue is full.
 *
 * Plan: Seq Scan on tasks with a HashAggregate by tenant.
 */
export async function countTasksByTenant(sql: Queryable): Promise<Map<string, number>> {
  const rows = await sql<{ tenantId: string; count: number }[]>`
    SELECT tenant_id AS "tenantId", count(*)::int AS count FROM tasks GROUP BY tenant_id`;
  return new Map(rows.map((row) => [row.tenantId, row.count]));
}

export interface LeaseToken {
  readonly taskId: string;
  readonly owner: string;
  readonly attempt: number;
}

/**
 * Deletes a task only while `owner` still holds its lease for `attempt`, and returns its
 * run id; undefined means the lease was lost and nothing changed. This is the fencing
 * check: a worker whose lease expired is refused even before the reaper notices (D10), and
 * a worker replaced by a newer claim no longer matches the attempt.
 *
 * Concurrent writers are safe without an explicit lock: a DELETE that waits on a row
 * another transaction changed re-checks the WHERE clause against the committed row, so a
 * racing reaper, claim or duplicate completion leaves this one with zero rows.
 *
 * Plan: primary-key lookup on tasks_pkey.
 */
export async function deleteLeasedTask(
  tx: Queryable,
  lease: LeaseToken,
): Promise<string | undefined> {
  const [row] = await tx<{ runId: string }[]>`
    DELETE FROM tasks
    WHERE id = ${lease.taskId}::bigint
      AND lease_owner = ${lease.owner}
      AND attempt = ${lease.attempt}
      AND lease_expires_at > now()
    RETURNING run_id AS "runId"`;
  return row?.runId;
}

export interface LockedTask {
  readonly runId: string;
  readonly tenantId: string;
  readonly queue: string;
  readonly workflow: string;
  /** Consecutive failures of the run's next step. */
  readonly stepFailures: number;
}

/**
 * Locks a task only while `owner` still holds its lease for `attempt`; undefined means the
 * lease was lost. The same fencing as deleteLeasedTask, for changes that keep the task.
 * The row lock serialises every other report, completion, claim and reaper for this task
 * until the transaction ends.
 *
 * Plan: primary-key lookup on tasks_pkey.
 */
export async function lockLeasedTask(
  tx: Queryable,
  lease: LeaseToken,
): Promise<LockedTask | undefined> {
  const [row] = await tx<LockedTask[]>`
    SELECT run_id AS "runId", tenant_id AS "tenantId", queue, workflow,
           step_failures AS "stepFailures"
    FROM tasks
    WHERE id = ${lease.taskId}::bigint
      AND lease_owner = ${lease.owner}
      AND attempt = ${lease.attempt}
      AND lease_expires_at > now()
    FOR UPDATE`;
  return row;
}

/**
 * A step was recorded: the run made progress, so the counts that bound retries start over
 * (a step's failures, and leases lost in a row), and the lease is renewed. Callers have
 * fenced the lease.
 */
export async function recordProgress(
  tx: Queryable,
  taskId: string,
  leaseMs: number,
): Promise<void> {
  await tx`
    UPDATE tasks
    SET lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}),
        step_failures = 0, lease_expiries = 0
    WHERE id = ${taskId}::bigint`;
}

/**
 * Gives a held task back to the queue to run again after `delayMs`, recording how often
 * its next step has failed. Callers have fenced the lease.
 */
export async function rescheduleTask(
  tx: Queryable,
  taskId: string,
  stepFailures: number,
  delayMs: number,
): Promise<void> {
  await tx`
    UPDATE tasks
    SET lease_owner = NULL, lease_expires_at = NULL, step_failures = ${stepFailures},
        run_after = now() + make_interval(secs => ${delayMs / 1000})
    WHERE id = ${taskId}::bigint`;
}

/** Removes a held task whose run has ended. Callers have fenced the lease. */
export async function deleteTask(tx: Queryable, taskId: string): Promise<void> {
  await tx`DELETE FROM tasks WHERE id = ${taskId}::bigint`;
}

/**
 * Renews every listed lease that `owner` still holds, in one statement, and returns the
 * ids it renewed. An expired lease is not revived: the reaper or another worker may
 * already have it.
 *
 * The rows are locked in id order first, as step-report batches lock theirs
 * (lockLeasedTasks): a heartbeat renewing a worker's leases in another order deadlocked
 * with those batches under load, each aborted only after Postgres's one-second deadlock
 * timeout (found by the soak, D99).
 *
 * Plan: Nested Loop over the unnested pairs with a primary-key lookup each, then a sort
 * and LockRows; the UPDATE finds the locked rows by primary key.
 */
export async function renewLeases(
  tx: Queryable,
  owner: string,
  leases: readonly { readonly taskId: string; readonly attempt: number }[],
  leaseMs: number,
): Promise<string[]> {
  if (leases.length === 0) return [];
  const rows = await tx<{ id: string }[]>`
    WITH held AS (
      SELECT t.id FROM tasks t
      JOIN unnest(${leases.map((l) => l.taskId)}::bigint[], ${leases.map((l) => l.attempt)}::int[])
           AS listed(id, attempt)
        ON t.id = listed.id AND t.attempt = listed.attempt
      WHERE t.lease_owner = ${owner} AND t.lease_expires_at > now()
      ORDER BY t.id
      FOR UPDATE OF t
    )
    UPDATE tasks t
    SET lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000})
    FROM held
    WHERE t.id = held.id
    RETURNING t.id::text AS id`;
  return rows.map((row) => row.id);
}

export interface LockedLease extends LockedTask {
  readonly taskId: string;
}

/**
 * The batch form of lockLeasedTask: locks every task in `leases` that its owner still
 * holds for its attempt, in id order (so two batches never wait on each other in a cycle),
 * and returns them by task id. A lease missing from the result was lost. One statement for
 * the whole batch.
 *
 * Plan: Nested Loop over the unnested leases with a primary-key lookup each, then LockRows.
 */
export async function lockLeasedTasks(
  tx: Queryable,
  leases: readonly LeaseToken[],
): Promise<Map<string, LockedLease>> {
  if (leases.length === 0) return new Map();
  const rows = await tx<LockedLease[]>`
    SELECT t.id::text AS "taskId", t.run_id AS "runId", t.tenant_id AS "tenantId", t.queue,
           t.workflow, t.step_failures AS "stepFailures"
    FROM tasks t
    JOIN unnest(${leases.map((l) => l.taskId)}::bigint[], ${leases.map((l) => l.owner)}::text[],
                ${leases.map((l) => l.attempt)}::int[]) AS held(id, owner, attempt)
      ON t.id = held.id AND t.lease_owner = held.owner AND t.attempt = held.attempt
    WHERE t.lease_expires_at > now()
    ORDER BY t.id
    FOR UPDATE OF t`;
  return new Map(rows.map((row) => [row.taskId, row]));
}

/**
 * After a batch of step reports: renews each listed lease, and for the
 * tasks that recorded a step also starts their retry counts over. Callers hold the locks.
 */
export async function renewAfterReports(
  tx: Queryable,
  progressed: readonly string[],
  unchanged: readonly string[],
  leaseMs: number,
): Promise<void> {
  if (progressed.length === 0 && unchanged.length === 0) return;
  await tx`
    UPDATE tasks
    SET lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000}),
        step_failures = CASE WHEN id = ANY(${[...progressed]}::bigint[]) THEN 0 ELSE step_failures END,
        lease_expiries = CASE WHEN id = ANY(${[...progressed]}::bigint[]) THEN 0 ELSE lease_expiries END
    WHERE id = ANY(${[...progressed, ...unchanged]}::bigint[])`;
}
