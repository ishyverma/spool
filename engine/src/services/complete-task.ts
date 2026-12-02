import type { Sql } from "postgres";
import { LeaseLostError } from "../domain/errors.js";
import type { JsonValue } from "../domain/json.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { succeedRun } from "../store/runs.js";
import { deleteLeasedTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";

export interface CompleteTaskCommand {
  readonly taskId: string;
  readonly workerId: string;
  /** The fencing token the claim returned. */
  readonly attempt: number;
  readonly output: JsonValue;
}

export interface CompleteTaskDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
}

/**
 * Finishes a run: the fenced task delete and the run's move to succeeded commit together
 * or not at all, so a run is never succeeded with its task still queued, nor its task
 * gone with the run unfinished. A stale completion changes nothing, is counted, and
 * fails with LeaseLostError.
 */
export async function completeTask(
  deps: CompleteTaskDeps,
  command: CompleteTaskCommand,
): Promise<{ readonly runId: string }> {
  try {
    return await withTransaction(deps.sql, async (tx) => {
      const runId = await deleteLeasedTask(tx, {
        taskId: command.taskId,
        owner: command.workerId,
        attempt: command.attempt,
      });
      if (runId === undefined) throw new LeaseLostError();
      // A live task belongs to an active run, so this failing is a bug, not a client error;
      // throwing rolls the task delete back.
      if (!(await succeedRun(tx, runId, command.output))) {
        throw new Error(`run ${runId} has a live task but cannot succeed from its status`);
      }
      return { runId };
    });
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
}
