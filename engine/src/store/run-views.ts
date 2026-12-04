import type { JsonValue } from "../domain/json.js";
import type { RunStatus } from "../domain/run-status.js";
import type { Queryable } from "./transaction.js";

/** The most runs one page of a listing returns. */
export const MAX_RUNS_PAGE = 200;

export interface RunSummaryRow {
  readonly id: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly status: RunStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly idempotencyKey: string | null;
  readonly concurrencyKey: string | null;
  readonly queue: string | null;
  readonly replayOf: string | null;
  readonly replayFrom: number | null;
}

export interface RunFilter {
  readonly tenantId?: string;
  readonly workflow?: string;
  readonly status?: RunStatus;
  /** Only runs created before this one: the previous page's last run. */
  readonly before?: string;
  readonly limit: number;
}

export interface RunPage {
  readonly runs: readonly RunSummaryRow[];
  /** True when more runs match beyond this page. */
  readonly more: boolean;
}

/**
 * Runs matching `filter`, newest first, a page at a time. Run ids are UUIDv7, so id order
 * is creation order and a page continues from the last id of the one before, which stays
 * correct while new runs arrive (keyset paging, never OFFSET).
 *
 * Each filter is added only when given, so every combination is planned for what it
 * asks. Plans: with a tenant, an Index Scan on runs_tenant (tenant_id, id DESC); for
 * failed runs, on the partial runs_failed (error IS NOT NULL), which holds only failed
 * runs; otherwise a backward Index Scan on runs_pkey, the other filters checked per row
 * and stopping at the page size (docs/QUERY_PLANS.md).
 */
export async function listRuns(sql: Queryable, filter: RunFilter): Promise<RunPage> {
  if (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > MAX_RUNS_PAGE) {
    throw new RangeError(`limit must be an integer from 1 to ${String(MAX_RUNS_PAGE)}`);
  }
  const empty = sql``;
  const rows = await sql<RunSummaryRow[]>`
    SELECT id, tenant_id AS "tenantId", workflow, status, created_at AS "createdAt",
           updated_at AS "updatedAt", idempotency_key AS "idempotencyKey",
           concurrency_key AS "concurrencyKey", queue, replay_of AS "replayOf",
           replay_from AS "replayFrom"
    FROM runs
    WHERE true
      ${filter.tenantId === undefined ? empty : sql`AND tenant_id = ${filter.tenantId}`}
      ${filter.workflow === undefined ? empty : sql`AND workflow = ${filter.workflow}`}
      ${filter.status === undefined ? empty : sql`AND status = ${filter.status}`}
      ${filter.status === "failed" ? sql`AND error IS NOT NULL` : empty}
      ${filter.before === undefined ? empty : sql`AND id < ${filter.before}::uuid`}
    ORDER BY id DESC
    LIMIT ${filter.limit + 1}`;
  return { runs: rows.slice(0, filter.limit), more: rows.length > filter.limit };
}

export interface RecordedStep {
  readonly seq: number;
  readonly name: string;
  readonly kind: "run" | "llm" | "sleep" | "wait_event" | "rate";
  readonly output: JsonValue;
  readonly attempts: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly model: string | null;
  readonly tokensIn: number | null;
  readonly tokensOut: number | null;
  readonly costUsd: number | null;
}

export interface FailedAttempt {
  readonly seq: number;
  readonly failure: number;
  readonly error: JsonValue;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface RunTaskState {
  readonly queue: string;
  readonly runAfter: string;
  readonly attempt: number;
  readonly stepFailures: number;
  /** Null while no worker holds the run. */
  readonly leaseExpiresAt: string | null;
}

export interface RunWaitState {
  readonly kind: "sleep" | "event";
  readonly wakeAt: string;
  readonly eventName: string | null;
}

export interface RunDetail extends RunSummaryRow {
  readonly input: JsonValue;
  readonly output: JsonValue | null;
  readonly error: JsonValue | null;
  readonly steps: readonly RecordedStep[];
  readonly attempts: readonly FailedAttempt[];
  readonly task: RunTaskState | null;
  readonly wait: RunWaitState | null;
}

/**
 * One run with its journal, failed attempts, and its task or wait, or undefined when no
 * such run exists. One statement, so every part comes from the same snapshot: a step
 * recorded meanwhile is either in the journal with the task that follows it, or neither.
 * Timestamps inside the parts come back as ISO strings from json_build_object.
 *
 * Plan: a primary-key lookup on runs, then on steps, step_attempts, tasks (run_id unique)
 * and waits by run id.
 */
export async function getRunDetail(sql: Queryable, runId: string): Promise<RunDetail | undefined> {
  const [row] = await sql<RunDetail[]>`
    SELECT r.id, r.tenant_id AS "tenantId", r.workflow, r.status, r.created_at AS "createdAt",
           r.updated_at AS "updatedAt", r.idempotency_key AS "idempotencyKey",
           r.concurrency_key AS "concurrencyKey", r.queue, r.replay_of AS "replayOf",
           r.replay_from AS "replayFrom", r.input, r.output, r.error,
           coalesce((
             SELECT json_agg(json_build_object(
                      'seq', s.seq, 'name', s.name, 'kind', s.kind, 'output', s.output,
                      'attempts', s.attempts, 'startedAt', s.started_at,
                      'finishedAt', s.finished_at, 'model', s.model, 'tokensIn', s.tokens_in,
                      'tokensOut', s.tokens_out, 'costUsd', s.cost_usd::float8)
                    ORDER BY s.seq)
             FROM steps s WHERE s.run_id = r.id), '[]'::json) AS steps,
           coalesce((
             SELECT json_agg(json_build_object(
                      'seq', a.seq, 'failure', a.failure, 'error', a.error,
                      'startedAt', a.started_at, 'finishedAt', a.finished_at)
                    ORDER BY a.seq, a.failure)
             FROM step_attempts a WHERE a.run_id = r.id), '[]'::json) AS attempts,
           (SELECT json_build_object(
                     'queue', t.queue, 'runAfter', t.run_after, 'attempt', t.attempt,
                     'stepFailures', t.step_failures,
                     'leaseExpiresAt', CASE WHEN t.lease_owner IS NOT NULL
                                            THEN t.lease_expires_at END)
            FROM tasks t WHERE t.run_id = r.id) AS task,
           (SELECT json_build_object('kind', w.kind, 'wakeAt', w.wake_at,
                                     'eventName', w.event_name)
            FROM waits w WHERE w.run_id = r.id) AS wait
    FROM runs r
    WHERE r.id = ${runId}::uuid`;
  return row;
}

/**
 * A short text that changes whenever anything GetRun shows about the run changes: its
 * status, a step recorded, an attempt failed, a claim, a backoff, a sleep or a wait. Cheap
 * enough to poll per watcher; undefined when there is no such run.
 *
 * Plan: primary-key lookups on runs, tasks (run_id unique) and waits, and index-only
 * counts on the steps and step_attempts primary keys.
 */
export async function runFingerprint(sql: Queryable, runId: string): Promise<string | undefined> {
  const [row] = await sql<{ fingerprint: string }[]>`
    SELECT concat_ws('|', r.status, r.updated_at,
             (SELECT count(*) FROM steps WHERE run_id = r.id),
             (SELECT count(*) FROM step_attempts WHERE run_id = r.id),
             (SELECT concat_ws(',', t.attempt, t.run_after, t.lease_owner IS NOT NULL)
              FROM tasks t WHERE t.run_id = r.id),
             (SELECT w.wake_at FROM waits w WHERE w.run_id = r.id)) AS fingerprint
    FROM runs r WHERE r.id = ${runId}::uuid`;
  return row?.fingerprint;
}
