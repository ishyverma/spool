import type { Sql } from "postgres";
import { InvalidArgumentError, LeaseLostError, StepMismatchError } from "../domain/errors.js";
import { classifyStepReport, MAX_STEPS_PER_RUN } from "../domain/journal.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { markRunSleeping } from "../store/runs.js";
import { insertStep, journalPosition } from "../store/steps.js";
import { deleteTask, lockLeasedTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";
import { insertSleep } from "../store/waits.js";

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
    await withTransaction(deps.sql, async (tx) => {
      const locked = await lockLeasedTask(tx, {
        taskId: command.taskId,
        owner: command.workerId,
        attempt: command.attempt,
      });
      if (locked === undefined) throw new LeaseLostError();
      const { runId } = locked;

      const position = await journalPosition(tx, runId, command.seq);
      const outcome = classifyStepReport(position, command);
      switch (outcome.kind) {
        case "mismatch":
          throw new StepMismatchError(command.seq);
        case "duplicate":
          throw new InvalidArgumentError(
            `step ${String(command.seq)} is already recorded; a recorded sleep is replayed, not started again`,
          );
        case "gap":
          throw new InvalidArgumentError(
            `seq ${String(command.seq)} skips ahead: expected step ${String(outcome.expected)}`,
          );
        case "too_many_steps":
          throw new InvalidArgumentError(
            `a run may record at most ${String(MAX_STEPS_PER_RUN)} steps`,
          );
        case "record":
          break;
      }

      await insertStep(tx, {
        runId,
        kind: "sleep",
        seq: command.seq,
        name: command.name,
        output: null,
        durationMs: 0,
      });
      await deleteTask(tx, command.taskId);
      await insertSleep(tx, {
        runId,
        seq: command.seq,
        tenantId: locked.tenantId,
        queue: locked.queue,
        workflow: locked.workflow,
        durationMs: command.durationMs,
      });
      // A run with a task is queued or running, both of which may sleep; throwing rolls back.
      if (!(await markRunSleeping(tx, runId))) {
        throw new Error(`run ${runId} has a task but cannot move to sleeping`);
      }
    });
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
}
