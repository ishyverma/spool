import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { EngineMetrics } from "../observability/metrics.js";
import { isDatabaseUnavailable } from "../store/errors.js";
import { MAX_CLAIM_BATCH, releaseExpiredLeases } from "../store/tasks.js";
import type { Queryable } from "../store/transaction.js";

/**
 * Batches per sweep. A backlog bigger than this (a mass worker crash) is finished by the
 * next sweeps, so one sweep cannot hold a connection indefinitely.
 */
const MAX_BATCHES_PER_SWEEP = 20;

export interface ReaperOptions {
  readonly sql: Queryable;
  readonly intervalMs: number;
  readonly metrics: EngineMetrics;
  readonly logger: Logger;
  /** Leases released per statement; defaults to the claim batch cap. */
  readonly batchSize?: number;
}

export interface Reaper {
  /** Releases expired leases now and returns how many; used by tests. */
  sweep(): Promise<number>;
  /** Cancels the pending wait and resolves once the loop has exited. */
  stop(): Promise<void>;
}

/**
 * Returns tasks whose lease expired, because their worker crashed or stalled, to the
 * queue. Every engine runs one: the release query uses SKIP LOCKED and re-checks expiry
 * on the database clock, so concurrent reapers release each task once and never take a
 * lease that a heartbeat just extended.
 */
export function startReaper(options: ReaperOptions): Reaper {
  const { sql, intervalMs, metrics, logger } = options;
  const batchSize = options.batchSize ?? MAX_CLAIM_BATCH;

  const sweep = async (): Promise<number> => {
    let released = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_SWEEP; batch++) {
      const ids = await releaseExpiredLeases(sql, batchSize);
      released += ids.length;
      // Counted per committed batch, so a later failure in the sweep loses no count.
      metrics.leaseExpired.inc(ids.length);
      if (ids.length < batchSize) break;
    }
    // Ids are not logged: a mass crash would make one huge line. The count says enough.
    if (released > 0) logger.info({ released }, "expired leases returned to the queue");
    return released;
  };

  const stopping = new AbortController();
  const loop = (async () => {
    while (!stopping.signal.aborted) {
      try {
        await delay(intervalMs, undefined, { signal: stopping.signal });
      } catch {
        return; // Aborted while waiting: stop() was called.
      }
      try {
        await sweep();
      } catch (error) {
        // An outage is expected and retried on the next tick; anything else is a bug.
        if (isDatabaseUnavailable(error)) {
          logger.warn({ err: error }, "lease reaper sweep failed: database unavailable");
        } else {
          logger.error({ err: error }, "lease reaper sweep failed");
        }
      }
    }
  })();

  return {
    sweep,
    async stop() {
      stopping.abort();
      await loop;
    },
  };
}
