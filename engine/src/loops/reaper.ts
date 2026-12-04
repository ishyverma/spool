import type { Logger } from "pino";
import type { EngineMetrics } from "../observability/metrics.js";
import type { RunTracer } from "../observability/tracing.js";
import { isDatabaseUnavailable } from "../store/errors.js";
import { failExhaustedLeases, MAX_CLAIM_BATCH, releaseExpiredLeases } from "../store/tasks.js";
import type { Queryable } from "../store/transaction.js";
import { every } from "./every.js";

/**
 * Batches per sweep. A backlog bigger than this (a mass worker crash) is finished by the
 * next sweeps, so one sweep cannot hold a connection indefinitely.
 */
const MAX_BATCHES_PER_SWEEP = 20;

export interface ReaperOptions {
  readonly sql: Queryable;
  /** Told when leases went back to the queue, so idle streams can claim them (D98). */
  readonly onClaimable?: () => void;
  readonly intervalMs: number;
  readonly metrics: EngineMetrics;
  /** Writes runs and steps as traces; none when tracing is off. */
  readonly tracer?: RunTracer;
  readonly logger: Logger;
  /** Leases released per statement; defaults to the claim batch cap. */
  readonly batchSize?: number;
  /**
   * The lease-expiry cap (D9): a run whose lease expires this many times in a row without a
   * step recorded is failed instead of requeued. The engine always sets it; without it
   * (tests of the release itself) every expired lease is requeued.
   */
  readonly maxLeaseExpiries?: number;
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
  const { sql, intervalMs, metrics, logger, maxLeaseExpiries } = options;
  const batchSize = options.batchSize ?? MAX_CLAIM_BATCH;

  /** First the runs at the cap, so the release below never requeues one of them. */
  const failExhausted = async (): Promise<void> => {
    if (maxLeaseExpiries === undefined) return;
    let failed = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_SWEEP; batch++) {
      const runIds = await failExhaustedLeases(sql, batchSize, maxLeaseExpiries);
      failed += runIds.length;
      metrics.runsFailed.inc({ reason: "lease_expired" }, runIds.length);
      for (const runId of runIds) {
        options.tracer?.runEnded({ runId, status: "failed", reason: "lease_expired" });
      }
      if (runIds.length < batchSize) break;
    }
    // A run that keeps killing its workers needs an operator: a warning, with the count.
    if (failed > 0) {
      logger.warn({ failed, maxLeaseExpiries }, "runs failed: their lease kept expiring");
      // Their leases ended, which frees slots under any concurrency limits they held.
      options.onClaimable?.();
    }
  };

  const sweep = async (): Promise<number> => {
    await failExhausted();
    let released = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_SWEEP; batch++) {
      const ids = await releaseExpiredLeases(sql, batchSize, maxLeaseExpiries);
      released += ids.length;
      // Counted per committed batch, so a later failure in the sweep loses no count.
      metrics.leaseExpired.inc(ids.length);
      // Each released task runs again on another worker.
      metrics.retries.inc({ reason: "lease_expired" }, ids.length);
      if (ids.length < batchSize) break;
    }
    // Ids are not logged: a mass crash would make one huge line. The count says enough.
    if (released > 0) {
      logger.info({ released }, "expired leases returned to the queue");
      options.onClaimable?.();
    }
    return released;
  };

  const loop = every(intervalMs, sweep, (error) => {
    // An outage is expected and retried on the next tick; anything else is a bug.
    if (isDatabaseUnavailable(error)) {
      logger.warn({ err: error }, "lease reaper sweep failed: database unavailable");
    } else {
      logger.error({ err: error }, "lease reaper sweep failed");
    }
  });
  return { sweep, stop: () => loop.stop() };
}
