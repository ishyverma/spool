import type { JournalPosition } from "../domain/journal.js";
import type { JsonValue } from "../domain/json.js";
import { jsonb } from "./json.js";
import type { Queryable } from "./transaction.js";

export interface JournalEntry {
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
}

export type StepKind = "run" | "sleep" | "wait_event" | "llm" | "rate";

/** What a model call used and cost; cost is absent when the model has no price. */
export interface LlmRecord {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number | undefined;
}

export interface NewStep {
  readonly runId: string;
  readonly kind: StepKind;
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
  readonly durationMs: number;
  /** Set for kind `llm`. */
  readonly llm?: LlmRecord;
}

/**
 * Where the journal stands for one reported seq. Steps are gap-free from 0, so the next
 * seq is max + 1.
 *
 * Plan: two index scans on steps_pkey: a point lookup and a backward scan for the max.
 */
export async function journalPosition(
  tx: Queryable,
  runId: string,
  seq: number,
): Promise<JournalPosition> {
  const [row] = await tx<{ next: number; nameAtSeq: string | null }[]>`
    SELECT (SELECT coalesce(max(seq) + 1, 0) FROM steps WHERE run_id = ${runId})::int AS next,
           (SELECT name FROM steps WHERE run_id = ${runId} AND seq = ${seq}) AS "nameAtSeq"`;
  if (row === undefined) throw new Error("journal position query returned no row");
  return { next: row.next, nameAtSeq: row.nameAtSeq ?? undefined };
}

/**
 * Appends a succeeded step. A sleep is recorded when it starts, with a null output, so a
 * replay passes it at once; the wait itself lives in waits. Times come from the database clock; the start is derived from
 * the worker's reported duration so worker clock skew cannot distort the timeline.
 * Callers hold the task's row lock, so no other report for this run can race this insert;
 * the primary key would reject one if it did.
 */
export async function insertStep(tx: Queryable, step: NewStep): Promise<void> {
  const { llm } = step;
  await tx`
    INSERT INTO steps (run_id, seq, name, kind, status, output, attempts, model, tokens_in,
                       tokens_out, cost_usd, started_at, finished_at)
    VALUES (${step.runId}, ${step.seq}, ${step.name}, ${step.kind}, 'succeeded',
            ${jsonb(step.output)}::text::jsonb, 1, ${llm?.model ?? null}, ${llm?.inputTokens ?? null},
            ${llm?.outputTokens ?? null}, ${llm?.costUsd ?? null}::numeric,
            now() - make_interval(secs => ${step.durationMs / 1000}), now())`;
}

export interface StepError {
  readonly type: string;
  readonly message: string;
}

export interface FailedStepAttempt {
  readonly runId: string;
  readonly seq: number;
  /** 1 for the step's first failure, 2 for its second, and so on. */
  readonly failure: number;
  readonly name: string;
  readonly error: StepError;
  readonly durationMs: number;
}

/**
 * Keeps one failed attempt of a step, so a run's history shows every try, not only the one
 * that finally worked. The primary key (run_id, seq, failure) rejects a second record of
 * the same failure; callers hold the task's row lock, so none can race.
 */
export async function insertStepAttempt(tx: Queryable, attempt: FailedStepAttempt): Promise<void> {
  const error = { name: attempt.name, type: attempt.error.type, message: attempt.error.message };
  await tx`
    INSERT INTO step_attempts (run_id, seq, failure, error, started_at, finished_at)
    VALUES (${attempt.runId}, ${attempt.seq}, ${attempt.failure}, ${jsonb(error)}::text::jsonb,
            now() - make_interval(secs => ${attempt.durationMs / 1000}), now())`;
}

/**
 * The recorded steps of each run, in seq order. Steps are append-only, so a journal read
 * after a claim committed contains every step reported before it.
 *
 * Plan: index scan on steps_pkey for each run id.
 */
export async function loadJournals(
  sql: Queryable,
  runIds: readonly string[],
): Promise<Map<string, JournalEntry[]>> {
  const journals = new Map<string, JournalEntry[]>(runIds.map((id) => [id, []]));
  if (runIds.length === 0) return journals;
  const rows = await sql<(JournalEntry & { runId: string })[]>`
    SELECT run_id AS "runId", seq, name, output FROM steps
    WHERE run_id = ANY(${[...runIds]}::uuid[])
    ORDER BY run_id, seq`;
  for (const { runId, ...entry } of rows) journals.get(runId)?.push(entry);
  return journals;
}

/**
 * The batch form of journalPosition: for each (run, seq), where the run's journal stands.
 * One statement; positions come back in the order asked.
 *
 * Plan: per pair, an Index Only Scan Backward on steps_pkey for the max and a point lookup.
 */
export async function journalPositions(
  tx: Queryable,
  asked: readonly { readonly runId: string; readonly seq: number }[],
): Promise<JournalPosition[]> {
  if (asked.length === 0) return [];
  const rows = await tx<{ next: number; nameAtSeq: string | null }[]>`
    SELECT (SELECT coalesce(max(s.seq) + 1, 0) FROM steps s WHERE s.run_id = q.run_id)::int AS next,
           (SELECT s.name FROM steps s WHERE s.run_id = q.run_id AND s.seq = q.seq) AS "nameAtSeq"
    FROM unnest(${asked.map((a) => a.runId)}::uuid[], ${asked.map((a) => a.seq)}::int[])
         WITH ORDINALITY AS q(run_id, seq, ord)
    ORDER BY q.ord`;
  return rows.map((row) => ({ next: row.next, nameAtSeq: row.nameAtSeq ?? undefined }));
}

/** The batch form of insertStep for succeeded `run` and `llm` steps: one statement. */
export async function insertSteps(tx: Queryable, steps: readonly NewStep[]): Promise<void> {
  if (steps.length === 0) return;
  await tx`
    INSERT INTO steps (run_id, seq, name, kind, status, output, attempts, model, tokens_in,
                       tokens_out, cost_usd, started_at, finished_at)
    SELECT run_id, seq, name, kind, 'succeeded', output::jsonb, 1, model, tokens_in, tokens_out,
           cost_usd, now() - make_interval(secs => duration_ms / 1000.0), now()
    FROM unnest(${steps.map((s) => s.runId)}::uuid[], ${steps.map((s) => s.seq)}::int[],
                ${steps.map((s) => s.name)}::text[], ${steps.map((s) => s.kind)}::text[],
                ${steps.map((s) => jsonb(s.output))}::text[],
                ${steps.map((s) => s.llm?.model ?? null)}::text[],
                ${steps.map((s) => s.llm?.inputTokens ?? null)}::int[],
                ${steps.map((s) => s.llm?.outputTokens ?? null)}::int[],
                ${steps.map((s) => s.llm?.costUsd ?? null)}::numeric[],
                ${steps.map((s) => s.durationMs)}::int[])
         AS s(run_id, seq, name, kind, output, model, tokens_in, tokens_out, cost_usd, duration_ms)`;
}

/**
 * Copies `from`'s recorded steps before `beforeSeq` into `to`'s journal, unchanged: a
 * replay starts with them recorded, so a worker returns their outputs instead of running
 * them. The copies keep their times, models, tokens and costs.
 *
 * Plan: Index Scan on steps_pkey (run_id, seq < beforeSeq).
 */
export async function copySteps(
  tx: Queryable,
  from: string,
  to: string,
  beforeSeq: number,
): Promise<void> {
  await tx`
    INSERT INTO steps (run_id, seq, name, kind, status, output, error, attempts, model,
                       tokens_in, tokens_out, cost_usd, started_at, finished_at)
    SELECT ${to}::uuid, seq, name, kind, status, output, error, attempts, model, tokens_in,
           tokens_out, cost_usd, started_at, finished_at
    FROM steps WHERE run_id = ${from} AND seq < ${beforeSeq}`;
}
