import { InvalidArgumentError, LeaseLostError, StepMismatchError } from "../domain/errors.js";
import { classifyStepReport, MAX_STEPS_PER_RUN } from "../domain/journal.js";
import { journalPosition } from "../store/steps.js";
import { lockLeasedTask, type LockedTask } from "../store/tasks.js";
import type { Queryable } from "../store/transaction.js";

export interface NextStepClaim {
  readonly taskId: string;
  readonly workerId: string;
  readonly attempt: number;
  readonly seq: number;
  readonly name: string;
}

/**
 * The start of every transaction that parks a run at its next step (a sleep or a wait):
 * fences and locks the task, then checks that `seq` is the next step. A position already
 * recorded is refused rather than acknowledged: the worker must replay it, not start it
 * again, and the first copy of a parking request has given up the task anyway.
 */
export async function lockForNextStep(tx: Queryable, claim: NextStepClaim): Promise<LockedTask> {
  const locked = await lockLeasedTask(tx, {
    taskId: claim.taskId,
    owner: claim.workerId,
    attempt: claim.attempt,
  });
  if (locked === undefined) throw new LeaseLostError();
  const outcome = classifyStepReport(await journalPosition(tx, locked.runId, claim.seq), claim);
  switch (outcome.kind) {
    case "mismatch":
      throw new StepMismatchError(claim.seq);
    case "duplicate":
      throw new InvalidArgumentError(
        `step ${String(claim.seq)} is already recorded; replay it instead of starting it again`,
      );
    case "gap":
      throw new InvalidArgumentError(
        `seq ${String(claim.seq)} skips ahead: expected step ${String(outcome.expected)}`,
      );
    case "too_many_steps":
      throw new InvalidArgumentError(`a run may record at most ${String(MAX_STEPS_PER_RUN)} steps`);
    case "record":
      return locked;
  }
}
