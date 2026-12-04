import type { Sql } from "postgres";
import { RunNotFoundError } from "../domain/errors.js";
import type { RunStatus } from "../domain/run-status.js";
import type { EngineMetrics } from "../observability/metrics.js";
import type { RunTracer } from "../observability/tracing.js";
import { cancelRun as markCancelled, runStatus } from "../store/runs.js";
import { deleteRunTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";
import { deleteRunWait } from "../store/waits.js";

export interface CancelRunDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  readonly tracer?: RunTracer;
  /** Told the queue after the commit when the run held a slot under a concurrency limit. */
  readonly slotFreed?: (queue: string) => void;
}

export interface CancelRunResult {
  /** True when this call cancelled the run. */
  readonly cancelled: boolean;
  readonly status: RunStatus;
}

/**
 * Cancels a run that has not finished (F14), in one transaction: its task and any sleep or
 * event wait are deleted and the run becomes cancelled, so it never runs another step. A
 * worker holding it is stopped by fencing: its next report, heartbeat or completion finds
 * no lease (LEASE_LOST), and the SDK aborts the run's signal.
 *
 * Locks follow the order every other writer uses, task then wait then run, so a cancel
 * racing a completion, a sleep or a wake cannot deadlock with it. A wait resolved by an
 * event while this waited can queue a new task before the run is marked cancelled; with
 * the run row now locked and cancelled, the task and wait are deleted once more, and
 * nothing can queue the run again. Cancelling a finished run changes nothing.
 */
export async function cancelRun(deps: CancelRunDeps, runId: string): Promise<CancelRunResult> {
  const outcome = await withTransaction(deps.sql, async (tx) => {
    const task = await deleteRunTask(tx, runId);
    await deleteRunWait(tx, runId);
    if (!(await markCancelled(tx, runId))) {
      const status = await runStatus(tx, runId);
      if (status === undefined) throw new RunNotFoundError();
      // Finished already. The deletes above changed nothing: a run's task and wait are
      // removed in the transaction that finishes it.
      return { cancelled: false as const, status };
    }
    const late = await deleteRunTask(tx, runId);
    await deleteRunWait(tx, runId);
    return { cancelled: true as const, task: task ?? late };
  });
  if (!outcome.cancelled) return { cancelled: false, status: outcome.status };
  const { task } = outcome;
  if (task !== undefined && task.concurrencyKey !== null) deps.slotFreed?.(task.queue);
  deps.metrics.runsCancelled.inc();
  deps.tracer?.runEnded({ runId, status: "cancelled" });
  return { cancelled: true, status: "cancelled" };
}
