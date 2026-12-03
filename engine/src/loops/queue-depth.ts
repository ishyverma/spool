import type { Logger } from "pino";
import type { AdmissionControl } from "../services/admission.js";
import { countTasks, countTasksByTenant } from "../store/tasks.js";
import type { Queryable } from "../store/transaction.js";
import { every } from "./every.js";

export interface QueueDepthMonitorOptions {
  readonly sql: Queryable;
  readonly admission: AdmissionControl;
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
 * Keeps admission control's queue depth current, and while the queue is full, the tasks
 * each tenant holds (D102): a second query, run only then. The first measurement happens
 * before this returns, so an engine never serves traffic on a guess and fails fast when
 * the database is unusable. Later failures are logged and the last value kept.
 */
export async function startQueueDepthMonitor(
  options: QueueDepthMonitorOptions,
): Promise<QueueDepthMonitor> {
  const { sql, admission, intervalMs, logger } = options;
  const refresh = async () => {
    const depth = await countTasks(sql);
    admission.record(depth, admission.isFull(depth) ? await countTasksByTenant(sql) : undefined);
  };
  await refresh();

  const loop = every(intervalMs, refresh, (error) => {
    logger.warn({ err: error }, "queue depth measurement failed; keeping the last value");
  });
  return { refresh, stop: () => loop.stop() };
}
