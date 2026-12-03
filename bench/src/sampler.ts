import { setTimeout as delay } from "node:timers/promises";
import type postgres from "postgres";

/** The database over time during a long point (the PRD's soak: does anything decay?). */
export interface Sample {
  /** Seconds since the load started. */
  readonly atSec: number;
  /** Steps recorded per second since the previous sample. */
  readonly stepsPerSec: number;
  readonly tasksRows: number;
  /** tasks with its indexes: the hot queue, which must stay small. */
  readonly tasksBytes: number;
  readonly tasksDeadTuples: number;
  /** The history tables with their indexes, which grow with every run. */
  readonly stepsBytes: number;
  readonly runsBytes: number;
}

interface Snapshot {
  readonly stepsInserted: number;
  readonly tasksRows: number;
  readonly tasksBytes: number;
  readonly tasksDeadTuples: number;
  readonly stepsBytes: number;
  readonly runsBytes: number;
}

/**
 * Reads cheap counters only: inserts and dead tuples from pg_stat_user_tables (cumulative,
 * so no scan of a large table), relation sizes, and a count of the small tasks table. The
 * statistics are updated as transactions end, so a rate over a 30 s window is accurate.
 */
async function snapshot(sql: postgres.Sql): Promise<Snapshot> {
  const [row] = await sql<Snapshot[]>`
    SELECT (SELECT n_tup_ins FROM pg_stat_user_tables WHERE relname = 'steps')::float8 AS "stepsInserted",
           (SELECT count(*) FROM tasks)::int AS "tasksRows",
           pg_total_relation_size('tasks')::float8 AS "tasksBytes",
           (SELECT n_dead_tup FROM pg_stat_user_tables WHERE relname = 'tasks')::float8 AS "tasksDeadTuples",
           pg_total_relation_size('steps')::float8 AS "stepsBytes",
           pg_total_relation_size('runs')::float8 AS "runsBytes"`;
  if (row === undefined) throw new Error("the sampling query returned no row");
  return row;
}

/** Samples every `everyMs` until stopped; `stop()` returns the samples taken. */
export function startSampler(sql: postgres.Sql, everyMs: number): { stop(): Promise<Sample[]> } {
  const samples: Sample[] = [];
  const stopping = new AbortController();
  const loop = (async () => {
    const started = performance.now();
    let previous = await snapshot(sql);
    let previousAt = started;
    while (!stopping.signal.aborted) {
      try {
        await delay(everyMs, undefined, { signal: stopping.signal });
      } catch {
        return; // Stopped while waiting.
      }
      const now = await snapshot(sql);
      const at = performance.now();
      samples.push({
        atSec: Math.round((at - started) / 1000),
        stepsPerSec: (now.stepsInserted - previous.stepsInserted) / ((at - previousAt) / 1000),
        tasksRows: now.tasksRows,
        tasksBytes: now.tasksBytes,
        tasksDeadTuples: now.tasksDeadTuples,
        stepsBytes: now.stepsBytes,
        runsBytes: now.runsBytes,
      });
      previous = now;
      previousAt = at;
    }
  })();
  return {
    async stop() {
      stopping.abort();
      await loop;
      return samples;
    },
  };
}

/** Throughput change from the first quarter of the samples to the last, as a fraction. */
export function throughputDrift(samples: readonly Sample[]): number {
  const quarter = Math.max(1, Math.floor(samples.length / 4));
  const mean = (xs: readonly Sample[]) => xs.reduce((sum, s) => sum + s.stepsPerSec, 0) / xs.length;
  if (samples.length < 2) return Number.NaN;
  return mean(samples.slice(-quarter)) / mean(samples.slice(0, quarter)) - 1;
}
