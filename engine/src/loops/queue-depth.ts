import type { Logger } from "pino";
import type { EngineMetrics } from "../observability/metrics.js";
import type { AdmissionControl } from "../services/admission.js";
import { countTasksByQueue, countTasksByTenant } from "../store/tasks.js";
import type { Queryable } from "../store/transaction.js";
import { every } from "./every.js";

export interface QueueDepthMonitorOptions {
  readonly sql: Queryable;
  readonly admission: AdmissionControl;
  readonly metrics: EngineMetrics;
  readonly intervalMs: number;
  readonly logger: Logger;
}

export interface QueueDepthMonitor {
  /** Measures now; used by tests and by startup. */
  refresh(): Promise<void>;
  /** Cancels the pending wait and resolves once the loop has exited. */
  stop(): Promise<void>;
}

/**
 * Keeps admission control's queue depth and the queue depth gauge current, and while the queue is full, the tasks
 * each tenant holds (D102): a second query, run only then. The first measurement happens
 * before this returns, so an engine never serves traffic on a guess and fails fast when
 * the database is unusable. Later failures are logged and the last value kept.
 */
export async function startQueueDepthMonitor(
  options: QueueDepthMonitorOptions,
): Promise<QueueDepthMonitor> {
  const { sql, admission, metrics, intervalMs, logger } = options;
  const refresh = async () => {
    const byQueue = await countTasksByQueue(sql);
    let depth = 0;
    // Reset first, so a queue that emptied reads 0 instead of keeping its last count.
    metrics.queueDepth.reset();
    for (const [queue, count] of byQueue) {
      depth += count;
      metrics.queueDepth.set({ queue }, count);
    }
    admission.record(depth, admission.isFull(depth) ? await countTasksByTenant(sql) : undefined);
  };
  await refresh();

  const loop = every(intervalMs, refresh, (error) => {
    logger.warn({ err: error }, "queue depth measurement failed; keeping the last value");
  });
  return { refresh, stop: () => loop.stop() };
}
