import { setTimeout as delay } from "node:timers/promises";
import type { Sql } from "postgres";
import { RunNotFoundError } from "../domain/errors.js";
import { isTerminal } from "../domain/run-status.js";
import { getRunDetail, runFingerprint, type RunDetail } from "../store/run-views.js";

export interface WatchOptions {
  /** How often to look for a change. */
  readonly intervalMs: number;
  /** Stops the watch: the client left or the engine is shutting down. */
  readonly signal: AbortSignal;
}

/**
 * The run as it is now, then again each time it changes, until it finishes (F15): the
 * last snapshot yielded is the finished run. Polls a fingerprint of the run and reads it
 * whole only when the fingerprint changed, so a quiet run costs one small query per
 * interval per watcher, on any engine, whichever engine runs its steps. Throws
 * RunNotFoundError when there is no such run; returns early when `signal` aborts.
 */
export async function* watchRun(
  sql: Sql,
  runId: string,
  options: WatchOptions,
): AsyncGenerator<RunDetail> {
  let seen: string | undefined;
  while (!options.signal.aborted) {
    const fingerprint = await runFingerprint(sql, runId);
    if (fingerprint === undefined) throw new RunNotFoundError();
    if (fingerprint !== seen) {
      const run = await getRunDetail(sql, runId);
      if (run === undefined) throw new RunNotFoundError();
      // The snapshot may be newer than the fingerprint; the next look settles on it.
      seen = fingerprint;
      yield run;
      if (isTerminal(run.status)) return;
    }
    try {
      await delay(options.intervalMs, undefined, { signal: options.signal });
    } catch {
      return;
    }
  }
}
