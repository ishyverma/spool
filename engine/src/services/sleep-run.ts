import type { Sql } from "postgres";
import { LeaseLostError } from "../domain/errors.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { markRunParked } from "../store/runs.js";
import { insertStep } from "../store/steps.js";
import { deleteTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";
import { insertSleep } from "../store/waits.js";
import { lockForNextStep } from "./next-step.js";

export interface SleepRunCommand {
  readonly taskId: string;
  readonly workerId: string;
  /** The fencing token the claim returned. */
  readonly attempt: number;
  readonly seq: number;
  readonly name: string;
  readonly durationMs: number;
}

export interface SleepRunDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /**
   * Told the run's queue after the commit when the lease this ended had a concurrency key,
   * so a stream waiting on that key's limit hears that a slot came free (D103).
   */
  readonly slotFreed?: (queue: string) => void;
}

/**
 * Starts a sleep (F8). In one transaction (invariant 3): fences the lease, records the sleep
 * as the run's next step, gives up the task, writes the wake time and moves the run to
 * sleeping. A sleeping run so holds no worker, lease or connection; the waker queues it
 * again when the time comes, and the next worker replays the sleep from the journal.
 *
 * Not idempotent, like a failure report: the first copy removes the task, so a resent copy
 * gets LEASE_LOST. A sleep at a recorded position is refused: the worker must replay it.
 */
export async function sleepRun(deps: SleepRunDeps, command: SleepRunCommand): Promise<void> {
  try {
    const locked = await withTransaction(deps.sql, async (tx) => {
      const locked = await lockForNextStep(tx, command);
      const { runId } = locked;
      await insertStep(tx, {
        runId,
        kind: "sleep",
        seq: command.seq,
        name: command.name,
        output: null,
        durationMs: 0,
      });
      await deleteTask(tx, command.taskId);
      await insertSleep(tx, { ...locked, seq: command.seq, durationMs: command.durationMs });
      // A run with a task is queued or running, both of which may sleep; throwing rolls back.
      if (!(await markRunParked(tx, runId, "sleeping"))) {
        throw new Error(`run ${runId} has a task but cannot move to sleeping`);
      }
      return locked;
    });
    if (locked.concurrencyKey !== null) deps.slotFreed?.(locked.queue);
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
}
