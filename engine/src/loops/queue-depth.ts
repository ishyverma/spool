import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { AdmissionControl } from "../services/admission.js";
import { countTasks } from "../store/tasks.js";
import type { Queryable } from "../store/transaction.js";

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
 * Keeps admission control's queue depth current. The first measurement happens before
 * this returns, so an engine never serves traffic on a guess and fails fast when the
 * database is unusable. Later failures are logged and the last value kept.
 */
export async function startQueueDepthMonitor(
  options: QueueDepthMonitorOptions,
): Promise<QueueDepthMonitor> {
  const { sql, admission, intervalMs, logger } = options;
  const refresh = async () => {
    admission.record(await countTasks(sql));
  };
  await refresh();

  const stopping = new AbortController();
  const loop = (async () => {
    while (!stopping.signal.aborted) {
      try {
        await delay(intervalMs, undefined, { signal: stopping.signal });
      } catch {
        return; // Aborted while waiting: stop() was called.
      }
      try {
        await refresh();
      } catch (error) {
        logger.warn({ err: error }, "queue depth measurement failed; keeping the last value");
      }
    }
  })();

  return {
    refresh,
    async stop() {
      stopping.abort();
      await loop;
    },
  };
}
