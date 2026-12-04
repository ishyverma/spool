import type { Sql } from "postgres";
import { InvalidArgumentError, LeaseLostError } from "../domain/errors.js";
import { MAX_STEPS_PER_RUN } from "../domain/journal.js";
import { decideAfterStepFailure, type RetryPolicy } from "../domain/retry.js";
import type { EngineMetrics } from "../observability/metrics.js";
import type { RunTracer } from "../observability/tracing.js";
import { failRun } from "../store/runs.js";
import { insertStepAttempt, journalPosition, type StepError } from "../store/steps.js";
import { deleteTask, lockLeasedTask, rescheduleTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";

export interface FailStepCommand {
  readonly taskId: string;
  readonly workerId: string;
  /** The fencing token the claim returned. */
  readonly attempt: number;
  readonly seq: number;
  readonly name: string;
  readonly error: StepError;
  readonly retryable: boolean;
  /** How many times the step may run in all. */
  readonly maxAttempts: number;
  readonly durationMs: number;
}

export interface FailStepDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /** Writes runs and steps as traces; none when tracing is off. */
  readonly tracer?: RunTracer;
  readonly retry: RetryPolicy;
  /** Injected so tests can fix the jitter. */
  readonly random?: () => number;
  /**
   * Told the run's queue after the commit when the lease this ended had a concurrency key,
   * so a stream waiting on that key's limit hears that a slot came free (D103).
   */
  readonly slotFreed?: (queue: string) => void;
}

export type FailStepOutcome =
  | { readonly kind: "retry"; readonly delayMs: number }
  | { readonly kind: "failed"; readonly reason: "non_retryable" | "attempts_exhausted" };

/**
 * Records that the run's next step threw, and decides what follows, in one transaction:
 * the failed attempt is kept in step_attempts, then either the task goes back to the queue
 * to run again after a full-jitter backoff, or the task is removed and the run fails with
 * the error (invariant 3). Fenced like a step report: a worker that lost its lease changes
 * nothing.
 *
 * Not idempotent by design: the first copy releases the task, so a resent copy gets
 * LEASE_LOST, which is also what tells the worker the failure was already handled.
 */
export async function failStep(
  deps: FailStepDeps,
  command: FailStepCommand,
): Promise<FailStepOutcome> {
  let outcome: FailStepOutcome;
  // Set inside the transaction; used only once it has committed.
  let keyedQueue: string | undefined;
  let traced: { runId: string; tenantId: string; workflow: string; failure: number } | undefined;
  try {
    outcome = await withTransaction(deps.sql, async (tx): Promise<FailStepOutcome> => {
      const locked = await lockLeasedTask(tx, {
        taskId: command.taskId,
        owner: command.workerId,
        attempt: command.attempt,
      });
      if (locked === undefined) throw new LeaseLostError();
      const { runId } = locked;
      // Retried or failed, the task leaves this lease either way.
      if (locked.concurrencyKey !== null) keyedQueue = locked.queue;

      const { next } = await journalPosition(tx, runId, command.seq);
      if (command.seq !== next || command.seq >= MAX_STEPS_PER_RUN) {
        throw new InvalidArgumentError(
          `step ${String(next)} is the next step; a failure cannot be reported for step ${String(command.seq)}`,
        );
      }

      const failures = locked.stepFailures + 1;
      traced = { runId, tenantId: locked.tenantId, workflow: locked.workflow, failure: failures };
      await insertStepAttempt(tx, {
        runId,
        seq: command.seq,
        failure: failures,
        name: command.name,
        error: command.error,
        durationMs: command.durationMs,
      });

      const decision = decideAfterStepFailure(
        { failures, retryable: command.retryable, maxAttempts: command.maxAttempts },
        deps.retry,
        deps.random,
      );
      if (decision.kind === "retry") {
        await rescheduleTask(tx, command.taskId, failures, decision.delayMs);
        return decision;
      }
      await deleteTask(tx, command.taskId);
      const failed = await failRun(tx, runId, {
        reason: decision.reason,
        step: { seq: command.seq, name: command.name },
        attempts: failures,
        error: { type: command.error.type, message: command.error.message },
      });
      // A run with a task is queued or running, both of which may fail.
      if (!failed) throw new Error(`run ${runId} has a task but cannot move to failed`);
      return { kind: "failed", reason: decision.reason };
    });
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
  if (keyedQueue !== undefined) deps.slotFreed?.(keyedQueue);
  // Counted after the commit, so a rolled-back failure is not counted.
  deps.metrics.stepFailures.inc();
  if (outcome.kind === "failed") deps.metrics.runsFailed.inc({ reason: outcome.reason });
  else deps.metrics.retries.inc({ reason: "step_error" });
  if (traced !== undefined) {
    deps.tracer?.stepFailed({
      ...traced,
      seq: command.seq,
      name: command.name,
      durationMs: command.durationMs,
      error: command.error,
      outcome: outcome.kind === "retry" ? "retry" : "run_failed",
    });
    if (outcome.kind === "failed") {
      deps.tracer?.runEnded({
        runId: traced.runId,
        workflow: traced.workflow,
        tenantId: traced.tenantId,
        status: "failed",
        reason: outcome.reason,
      });
    }
  }
  return outcome;
}
