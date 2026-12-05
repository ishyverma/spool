import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type postgres from "postgres";
import { programPath, triggerRun, type Endpoint } from "../harness/engine.js";
import { JsonProcess } from "../harness/processes.js";
import type { RunRecord, StepRecord } from "./checker.js";

const WORKER_ENTRY = programPath("scenarios/worker");

export interface WorkerSettings {
  /** An engine, or a proxy in front of several. */
  readonly engine: Endpoint;
  readonly ledgerUrl: string;
  /** Each step takes a random time in this range, in milliseconds. */
  readonly stepMs: readonly [number, number];
  readonly concurrency: number;
}

export function spawnWorker(
  name: string,
  settings: WorkerSettings,
  onLine?: (line: unknown) => void,
): JsonProcess {
  return new JsonProcess(
    WORKER_ENTRY,
    {
      SPOOL_URL: settings.engine.url,
      SPOOL_API_KEY: settings.engine.apiKey,
      CHAOS_WORKER: name,
      CHAOS_LEDGER_URL: settings.ledgerUrl,
      CHAOS_STEP_MIN_MS: String(settings.stepMs[0]),
      CHAOS_STEP_MAX_MS: String(settings.stepMs[1]),
      CHAOS_CONCURRENCY: String(settings.concurrency),
    },
    onLine,
  );
}

const TERMINAL = ["succeeded", "failed", "cancelled"];

export async function terminalCount(sql: postgres.Sql, runIds: readonly string[]): Promise<number> {
  const [row] = await sql<{ done: number }[]>`
    SELECT count(*)::int AS done FROM runs
    WHERE id = ANY(${[...runIds]}::uuid[]) AND status = ANY(${TERMINAL}::text[])`;
  return row?.done ?? 0;
}

/** Spool's view of the runs, for the checker: run rows and their journals. */
export async function loadRuns(
  sql: postgres.Sql,
  runIds: readonly string[],
): Promise<{ runs: RunRecord[]; steps: StepRecord[] }> {
  const runs = await sql<RunRecord[]>`
    SELECT id, status, input, output FROM runs WHERE id = ANY(${[...runIds]}::uuid[])`;
  const steps = await sql<StepRecord[]>`
    SELECT run_id AS "runId", seq, name, output FROM steps
    WHERE run_id = ANY(${[...runIds]}::uuid[])`;
  return { runs: [...runs], steps: [...steps] };
}

/**
 * Triggers a run as a careful client does when the engine it reached may die mid-request:
 * on any failure it sends the same request again under the same idempotency key, so a
 * trigger that committed before its reply was lost returns the same run, not a second one.
 */
export async function triggerRetrying(
  endpoint: Endpoint,
  workflow: string,
  input: unknown,
  key = `chaos-${randomUUID()}`,
  attempts = 50,
  onFailure: (error: unknown) => void = () => undefined,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await triggerRun(endpoint, workflow, input, key);
    } catch (error) {
      onFailure(error);
      if (attempt >= attempts) throw error;
      await pause(100);
    }
  }
}
