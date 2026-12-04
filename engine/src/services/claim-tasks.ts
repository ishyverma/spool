import type { Sql } from "postgres";
import type { JsonValue } from "../domain/json.js";
import { loadRunInputs } from "../store/runs.js";
import { loadJournals, type JournalEntry } from "../store/steps.js";
import { claimTasks } from "../store/tasks.js";

export interface ClaimTasksCommand {
  readonly workerId: string;
  readonly queue: string;
  readonly workflows: readonly string[];
  /** The worker's free slots. */
  readonly maxTasks: number;
  /** The round-robin position: the tenant this engine served last on the queue. */
  readonly after?: string;
}

export interface WorkerClaim {
  /** In turn order across tenants. */
  readonly tasks: TaskAssignment[];
  /** Where the next claim on the queue should start. */
  readonly lastTenant: string;
  /** False when tenants were left unseen, so an empty claim may be retried at once. */
  readonly sawEveryTenant: boolean;
}

/** Where each queue's round-robin stands on this engine (D101). */
export class TenantTurns {
  readonly #after = new Map<string, string>();

  /** The tenant served last on `queue`: the next claim starts after it. */
  after(queue: string): string {
    return this.#after.get(queue) ?? "";
  }

  /** A claim on `queue` got as far as `tenant`. */
  advance(queue: string, tenant: string): void {
    this.#after.set(queue, tenant);
  }
}

export interface TaskAssignment {
  readonly taskId: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly workflow: string;
  readonly attempt: number;
  /** How long the task had been due when claimed (schedule lag). */
  readonly waitedMs: number;
  readonly input: JsonValue;
  /** Steps already recorded, in seq order: the worker replays them instead of running them. */
  readonly journal: readonly JournalEntry[];
}

/**
 * Leases tasks to a worker, taking turns across tenants, and attaches each run's input and
 * journal. The worker id is the lease owner, so only that worker's completion can pass
 * fencing.
 *
 * If the reply never reaches the worker, the leases simply expire and the reaper returns
 * the tasks to the queue: nothing here needs undoing.
 */
export async function claimTasksForWorker(
  sql: Sql,
  command: ClaimTasksCommand,
  leaseMs: number,
): Promise<WorkerClaim> {
  const claim = await claimTasks(sql, {
    queue: command.queue,
    workflows: command.workflows,
    owner: command.workerId,
    limit: command.maxTasks,
    leaseMs,
    ...(command.after === undefined ? {} : { after: command.after }),
  });
  const claimed = claim.tasks;
  const runIds = claimed.map((task) => task.runId);
  // Read after the claim committed: any step recorded under an earlier lease is included,
  // and none can be added meanwhile because only the new lease holder may report.
  const [inputs, journals] = await Promise.all([
    loadRunInputs(sql, runIds),
    loadJournals(sql, runIds),
  ]);
  const tasks = claimed.map((task) => {
    const input = inputs.get(task.runId);
    // Every task is created with its run in one transaction and runs are never deleted.
    if (input === undefined) throw new Error(`task ${task.id} has no run`);
    return {
      taskId: task.id,
      runId: task.runId,
      tenantId: task.tenantId,
      workflow: task.workflow,
      attempt: task.attempt,
      waitedMs: task.waitedMs,
      input,
      journal: journals.get(task.runId) ?? [],
    };
  });
  return { tasks, lastTenant: claim.lastTenant, sawEveryTenant: claim.sawEveryTenant };
}
