import type { JsonValue } from "../domain/json.js";
import { statusesThatCanBecome, type RunStatus } from "../domain/run-status.js";
import { jsonb } from "./json.js";
import type { Queryable } from "./transaction.js";

export interface NewRun {
  /** Set when an idempotency key already reserved the id; otherwise Postgres assigns a UUIDv7. */
  readonly id: string | undefined;
  readonly tenantId: string;
  readonly workflow: string;
  readonly input: JsonValue;
  readonly idempotencyKey: string | undefined;
  readonly concurrencyKey: string | undefined;
  readonly queue: string;
  /** For a replay: the run it copies its first steps from, and the first seq it runs again. */
  readonly replay?: { readonly of: string; readonly from: number };
}

export async function insertRun(tx: Queryable, run: NewRun): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO runs (id, tenant_id, workflow, status, input, idempotency_key, concurrency_key,
                      queue, replay_of, replay_from)
    VALUES (coalesce(${run.id ?? null}::uuid, uuidv7()), ${run.tenantId}, ${run.workflow},
            'queued', ${jsonb(run.input)}::text::jsonb, ${run.idempotencyKey ?? null},
            ${run.concurrencyKey ?? null}, ${run.queue}, ${run.replay?.of ?? null}::uuid,
            ${run.replay?.from ?? null}::int)
    RETURNING id`;
  if (row === undefined) throw new Error("INSERT ... RETURNING returned no row");
  return row.id;
}

/**
 * Inputs of the given runs, keyed by run id. Inputs never change after a trigger, so this
 * read needs no transaction with the claim that preceded it.
 *
 * Plan: primary-key lookups on runs_pkey.
 */
export async function loadRunInputs(
  sql: Queryable,
  runIds: readonly string[],
): Promise<Map<string, JsonValue>> {
  if (runIds.length === 0) return new Map();
  const rows = await sql<{ id: string; input: JsonValue }[]>`
    SELECT id, input FROM runs WHERE id = ANY(${[...runIds]}::uuid[])`;
  return new Map(rows.map((row) => [row.id, row.input]));
}

/**
 * Marks a run succeeded with its output. Returns false, changing nothing, when the run's
 * status does not allow it (domain/run-status.ts), so the database enforces the same
 * transitions as the code.
 */
export async function succeedRun(
  tx: Queryable,
  runId: string,
  output: JsonValue,
): Promise<boolean> {
  const rows = await tx`
    UPDATE runs
    SET status = 'succeeded', output = ${jsonb(output)}::text::jsonb, updated_at = now()
    WHERE id = ${runId} AND status = ANY(${statusesThatCanBecome("succeeded")}::text[])`;
  return rows.count === 1;
}

/**
 * Marks a run cancelled. Returns false, changing nothing, when the run's status does not
 * allow it (it finished) or there is no such run.
 */
export async function cancelRun(tx: Queryable, runId: string): Promise<boolean> {
  const rows = await tx`
    UPDATE runs SET status = 'cancelled', updated_at = now()
    WHERE id = ${runId} AND status = ANY(${statusesThatCanBecome("cancelled")}::text[])`;
  return rows.count === 1;
}

export interface ReplaySource {
  readonly tenantId: string;
  readonly workflow: string;
  readonly status: RunStatus;
  readonly input: JsonValue;
  readonly concurrencyKey: string | null;
  /** Null for a run from before runs kept their queue. */
  readonly queue: string | null;
  /** Steps in its journal. */
  readonly steps: number;
}

/** What a replay of a run starts from. Plan: primary-key lookups on runs and steps. */
export async function replaySource(
  tx: Queryable,
  runId: string,
): Promise<ReplaySource | undefined> {
  const [row] = await tx<ReplaySource[]>`
    SELECT tenant_id AS "tenantId", workflow, status, input,
           concurrency_key AS "concurrencyKey", queue,
           (SELECT count(*)::int FROM steps WHERE run_id = r.id) AS steps
    FROM runs r WHERE id = ${runId}`;
  return row;
}

/** A run's status, or undefined when there is no such run. */
export async function runStatus(tx: Queryable, runId: string): Promise<RunStatus | undefined> {
  const [row] = await tx<{ status: RunStatus }[]>`SELECT status FROM runs WHERE id = ${runId}`;
  return row?.status;
}

/**
 * Marks a run failed with a description of why: the dead-letter state. Returns false,
 * changing nothing, when the run's status does not allow it.
 */
export async function failRun(tx: Queryable, runId: string, error: JsonValue): Promise<boolean> {
  const rows = await tx`
    UPDATE runs
    SET status = 'failed', error = ${jsonb(error)}::text::jsonb, updated_at = now()
    WHERE id = ${runId} AND status = ANY(${statusesThatCanBecome("failed")}::text[])`;
  return rows.count === 1;
}

/**
 * Moves a run to running when its first step is recorded. Writes nothing once it is
 * already running, so later steps add no write to runs.
 */
export async function markRunRunning(tx: Queryable, runId: string): Promise<void> {
  await tx`
    UPDATE runs SET status = 'running', updated_at = now()
    WHERE id = ${runId} AND status = ANY(${statusesThatCanBecome("running")}::text[])`;
}

/**
 * Parks a run that has just started a sleep or a wait. Returns false, changing nothing,
 * when the run's status does not allow it.
 */
export async function markRunParked(
  tx: Queryable,
  runId: string,
  status: "sleeping" | "waiting",
): Promise<boolean> {
  const rows = await tx`
    UPDATE runs SET status = ${status}, updated_at = now()
    WHERE id = ${runId} AND status = ANY(${statusesThatCanBecome(status)}::text[])`;
  return rows.count === 1;
}

/** The batch form of markRunRunning: one statement for the runs that recorded a step. */
export async function markRunsRunning(tx: Queryable, runIds: readonly string[]): Promise<void> {
  if (runIds.length === 0) return;
  await tx`
    UPDATE runs SET status = 'running', updated_at = now()
    WHERE id = ANY(${[...runIds]}::uuid[])
      AND status = ANY(${statusesThatCanBecome("running")}::text[])`;
}
