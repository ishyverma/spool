import type { Sql } from "postgres";
import {
  IdempotencyConflictError,
  InvalidArgumentError,
  RunNotFinishedError,
  RunNotFoundError,
} from "../domain/errors.js";
import { isTerminal } from "../domain/run-status.js";
import { claimIdempotencyKey } from "../store/idempotency.js";
import { insertRun, replaySource } from "../store/runs.js";
import { copySteps } from "../store/steps.js";
import { insertTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";

export interface ReplayRunCommand {
  readonly runId: string;
  /** The first step to run again; the steps before it are copied as recorded. */
  readonly fromSeq: number;
  /** The queue for the new run; the original's when omitted, or "default" for old runs. */
  readonly queue: string | undefined;
  /** Makes a retried request return the same replay (shared with triggers' keys). */
  readonly idempotencyKey: string | undefined;
}

export interface ReplayRunResult {
  readonly runId: string;
  /** False when the idempotency key returned an earlier replay. */
  readonly created: boolean;
  /** Where the new run's task waits; meaningful when it was created. */
  readonly queue: string;
}

/**
 * Replays a finished run from a chosen step (F14) as a new run, in one transaction: the
 * same tenant, workflow and input, with the original's steps before `fromSeq` copied into
 * its journal, and a task to run the rest. The original is untouched, so its journal stays
 * append-only (invariant 4, D16), and the new run's steps get new idempotency keys
 * (`run_id:seq`): replaying a step runs its side effects again, which is what a replay is
 * for.
 */
export async function replayRun(
  sql: Sql,
  command: ReplayRunCommand,
  /** Admission control for the run's tenant (invariant 9): throws to shed the replay. */
  admit: (tenantId: string) => void = () => undefined,
): Promise<ReplayRunResult> {
  return withTransaction(sql, async (tx) => {
    const source = await replaySource(tx, command.runId);
    if (source === undefined) throw new RunNotFoundError();
    if (!isTerminal(source.status)) throw new RunNotFinishedError();
    if (command.fromSeq > source.steps) {
      throw new InvalidArgumentError(
        `fromSeq ${String(command.fromSeq)} is past the run's ${String(source.steps)} recorded steps`,
      );
    }
    const queue = command.queue ?? source.queue ?? "default";
    const { tenantId, workflow } = source;
    admit(tenantId);

    let reservedId: string | undefined;
    if (command.idempotencyKey !== undefined) {
      const claim = await claimIdempotencyKey(tx, {
        tenantId,
        workflow,
        key: command.idempotencyKey,
        // What the key stands for: this replay of this run, not the run's input.
        input: { replayOf: command.runId, fromSeq: command.fromSeq },
      });
      if (claim.kind === "existing") {
        if (!claim.sameInput) throw new IdempotencyConflictError();
        return { runId: claim.runId, created: false, queue };
      }
      reservedId = claim.runId;
    }

    const concurrencyKey = source.concurrencyKey ?? undefined;
    const runId = await insertRun(tx, {
      id: reservedId,
      tenantId,
      workflow,
      input: source.input,
      idempotencyKey: command.idempotencyKey,
      concurrencyKey,
      queue,
      replay: { of: command.runId, from: command.fromSeq },
    });
    await copySteps(tx, command.runId, runId, command.fromSeq);
    await insertTask(tx, { runId, queue, tenantId, workflow, concurrencyKey });
    return { runId, created: true, queue };
  });
}
