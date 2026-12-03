import type { Sql } from "postgres";
import { InvalidArgumentError, LeaseLostError, StepMismatchError } from "../domain/errors.js";
import { classifyStepReport, MAX_STEPS_PER_RUN } from "../domain/journal.js";
import type { JsonValue } from "../domain/json.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { markRunRunning } from "../store/runs.js";
import { insertStep, journalPosition } from "../store/steps.js";
import { extendLease, lockLeasedTask, recordProgress } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";

export interface ReportStepCommand {
  readonly taskId: string;
  readonly workerId: string;
  /** The fencing token the claim returned. */
  readonly attempt: number;
  readonly seq: number;
  readonly name: string;
  readonly output: JsonValue;
  readonly durationMs: number;
}

export interface ReportStepDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /** A report also renews the lease by this much. */
  readonly leaseMs: number;
}

/**
 * Records one finished step. Fencing, the journal append, the run's move to running and
 * the lease extension commit together (invariant 3), so a step is never recorded for a
 * worker that lost its lease, and never lost after it was acknowledged.
 *
 * Idempotent: a repeat of a recorded step under the same name changes nothing and is
 * acknowledged with `recorded: false`, so a worker can retry after a lost reply.
 */
export async function reportStep(
  deps: ReportStepDeps,
  command: ReportStepCommand,
): Promise<{ readonly recorded: boolean }> {
  try {
    return await withTransaction(deps.sql, async (tx) => {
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
        case "gap":
          throw new InvalidArgumentError(
            `seq ${String(command.seq)} skips ahead: expected step ${String(outcome.expected)}`,
          );
        case "too_many_steps":
          throw new InvalidArgumentError(
            `a run may record at most ${String(MAX_STEPS_PER_RUN)} steps`,
          );
        case "duplicate":
          await extendLease(tx, command.taskId, deps.leaseMs);
          return { recorded: false };
        case "record":
          await insertStep(tx, { runId, kind: "run", ...command });
          await markRunRunning(tx, runId);
          await recordProgress(tx, command.taskId, deps.leaseMs);
          return { recorded: true };
      }
    });
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
}
