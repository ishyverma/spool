import type { Logger } from "pino";
import type { EngineMetrics } from "../observability/metrics.js";
import { isDatabaseUnavailable } from "../store/errors.js";
import { MAX_CLAIM_BATCH } from "../store/tasks.js";
import type { Queryable } from "../store/transaction.js";
import { wakeDueWaits } from "../store/waits.js";
import { every } from "./every.js";

/** As for the reaper: a large backlog is finished by later sweeps, not one long one. */
const MAX_BATCHES_PER_SWEEP = 20;

export interface WakerOptions {
  readonly sql: Queryable;
  /** How often to look for runs to wake; a sleep or wait timeout ends up to this much late. */
  readonly intervalMs: number;
  readonly metrics: EngineMetrics;
  readonly logger: Logger;
  /** Told when runs were queued again, so idle streams can claim them (D98). */
  readonly onClaimable?: () => void;
  /** Runs woken per statement; defaults to the claim batch cap. */
  readonly batchSize?: number;
}

export interface Waker {
  /** Wakes every run that is due now and returns how many; used by tests. */
  sweep(): Promise<number>;
  /** Cancels the pending wait and resolves once the loop has exited. */
  stop(): Promise<void>;
}

/**
 * Queues parked runs again once their wake time passes: sleeps that ended and event waits
 * that timed out. Every engine runs one: the wake
 * statement uses SKIP LOCKED, so concurrent wakers wake each run once, and compares against
 * the database clock, so no engine wakes a run early because its own clock runs fast.
 */
export function startWaker(options: WakerOptions): Waker {
  const { sql, intervalMs, metrics, logger } = options;
  const batchSize = options.batchSize ?? MAX_CLAIM_BATCH;

  const sweep = async (): Promise<number> => {
    let woken = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_SWEEP; batch++) {
      const runIds = await wakeDueWaits(sql, batchSize);
      woken += runIds.length;
      // Counted per committed batch, so a later failure in the sweep loses no count.
      metrics.runsWoken.inc(runIds.length);
      if (runIds.length < batchSize) break;
    }
    if (woken > 0) {
      logger.debug({ woken }, "parked runs queued again");
      options.onClaimable?.();
    }
    return woken;
  };

  const loop = every(intervalMs, sweep, (error) => {
    if (isDatabaseUnavailable(error)) {
      logger.warn({ err: error }, "waker sweep failed: database unavailable");
    } else {
      logger.error({ err: error }, "waker sweep failed");
    }
  });
  return { sweep, stop: () => loop.stop() };
}
