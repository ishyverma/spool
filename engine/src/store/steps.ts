import type { JournalPosition } from "../domain/journal.js";
import type { JsonValue } from "../domain/json.js";
import { jsonb } from "./json.js";
import type { Queryable } from "./transaction.js";

export interface JournalEntry {
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
}

export interface NewStep {
  readonly runId: string;
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
  readonly durationMs: number;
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
 * Appends a succeeded step. Times come from the database clock; the start is derived from
 * the worker's reported duration so worker clock skew cannot distort the timeline.
 * Callers hold the task's row lock, so no other report for this run can race this insert;
 * the primary key would reject one if it did.
 */
export async function insertStep(tx: Queryable, step: NewStep): Promise<void> {
  await tx`
    INSERT INTO steps (run_id, seq, name, kind, status, output, attempts, started_at, finished_at)
    VALUES (${step.runId}, ${step.seq}, ${step.name}, 'run', 'succeeded',
            ${jsonb(step.output)}::text::jsonb, 1,
            now() - make_interval(secs => ${step.durationMs / 1000}), now())`;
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
