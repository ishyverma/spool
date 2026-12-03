import type { Sql } from "postgres";
import { InvalidArgumentError, LeaseLostError, StepMismatchError } from "../domain/errors.js";
import { classifyStepReport, MAX_STEPS_PER_RUN } from "../domain/journal.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { takeTokens } from "../store/limits.js";
import { markRunParked, markRunRunning } from "../store/runs.js";
import { insertStep, journalPosition } from "../store/steps.js";
import { deleteTask, lockLeasedTask, recordProgress } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";
import { insertSleep } from "../store/waits.js";

export interface ThrottleCommand {
  readonly taskId: string;
  readonly workerId: string;
  /** The fencing token the claim returned. */
  readonly attempt: number;
  readonly seq: number;
  readonly name: string;
  /** The rate limit's key, such as a model provider's account. */
  readonly key: string;
  /** Tokens to take: 1 for one request. */
  readonly cost: number;
}

export interface ThrottleDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /** The lease is renewed when the run goes on at once. */
  readonly leaseMs: number;
  /**
   * Told the run's queue after the commit when the run parked and its lease had a
   * concurrency key, so a stream waiting on that key's limit hears of the freed slot.
   */
  readonly slotFreed?: (queue: string) => void;
}

/** How long until the token is due: 0 means the run goes on now; more means it parked. */
export interface ThrottleOutcome {
  readonly waitMs: number;
}

/**
 * Takes a token from a key's rate limit before a step (F11, D104), in one transaction
 * (invariant 3): fences the lease, records step `seq` as the token taken, and either renews
 * the lease when the token is due now, or parks the run like a sleep until it is due, so a
 * run waiting for a rate limit holds no worker, lease or connection. Because the token and
 * its step commit together, a replay finds the step recorded and never takes it twice.
 *
 * A resend of a request that was answered with "go on" finds its step recorded under the
 * same name while the lease is still held, and is answered "go on" again; after a park the
 * lease is gone and a resend gets LEASE_LOST, as for a sleep.
 */
export async function throttleStep(
  deps: ThrottleDeps,
  command: ThrottleCommand,
): Promise<ThrottleOutcome> {
  try {
    const { waitMs, parked } = await withTransaction(deps.sql, async (tx) => {
      const locked = await lockLeasedTask(tx, {
        taskId: command.taskId,
        owner: command.workerId,
        attempt: command.attempt,
      });
      if (locked === undefined) throw new LeaseLostError();
      const { runId } = locked;
      const outcome = classifyStepReport(await journalPosition(tx, runId, command.seq), command);
      switch (outcome.kind) {
        case "duplicate":
          return { waitMs: 0, parked: undefined };
        case "mismatch":
          throw new StepMismatchError(command.seq);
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

      const waitMs = await takeTokens(tx, command.key, command.cost);
      await insertStep(tx, {
        runId,
        kind: "rate",
        seq: command.seq,
        name: command.name,
        output: { key: command.key, waitMs },
        durationMs: 0,
      });
      if (waitMs === 0) {
        await markRunRunning(tx, runId);
        await recordProgress(tx, command.taskId, deps.leaseMs);
        return { waitMs, parked: undefined };
      }
      // Parked like a sleep: the waker queues the run again once the token is due.
      await deleteTask(tx, command.taskId);
      await insertSleep(tx, { ...locked, seq: command.seq, durationMs: waitMs });
      if (!(await markRunParked(tx, runId, "sleeping"))) {
        throw new Error(`run ${runId} has a task but cannot move to sleeping`);
      }
      return { waitMs, parked: locked };
    });
    if (parked !== undefined && parked.concurrencyKey !== null) deps.slotFreed?.(parked.queue);
    return { waitMs };
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
}
