import type { Sql } from "postgres";
import type { JsonValue } from "../domain/json.js";
import { loadRunInputs } from "../store/runs.js";
import { claimTasks } from "../store/tasks.js";

export interface ClaimTasksCommand {
  readonly workerId: string;
  readonly queue: string;
  readonly workflows: readonly string[];
  /** The worker's free slots. */
  readonly maxTasks: number;
}

export interface TaskAssignment {
  readonly taskId: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly attempt: number;
  readonly input: JsonValue;
}

/**
 * Leases tasks to a worker and attaches each run's input. The worker id is the lease
 * owner, so only that worker's completion can pass fencing.
 *
 * If the reply never reaches the worker, the leases simply expire and the reaper returns
 * the tasks to the queue: nothing here needs undoing.
 */
export async function claimTasksForWorker(
  sql: Sql,
  command: ClaimTasksCommand,
  leaseMs: number,
): Promise<TaskAssignment[]> {
  const claimed = await claimTasks(sql, {
    queue: command.queue,
    workflows: command.workflows,
    owner: command.workerId,
    limit: command.maxTasks,
    leaseMs,
  });
  const inputs = await loadRunInputs(
    sql,
    claimed.map((task) => task.runId),
  );
  return claimed.map((task) => {
    const input = inputs.get(task.runId);
    // Every task is created with its run in one transaction and runs are never deleted.
    if (input === undefined) throw new Error(`task ${task.id} has no run`);
    return {
      taskId: task.id,
      runId: task.runId,
      tenantId: task.tenantId,
      workflow: task.workflow,
      attempt: task.attempt,
      input,
    };
  });
}
