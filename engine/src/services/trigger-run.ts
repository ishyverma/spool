import type { Sql } from "postgres";
import { IdempotencyConflictError } from "../domain/errors.js";
import type { JsonValue } from "../domain/json.js";
import { claimIdempotencyKey } from "../store/idempotency.js";
import { insertRun } from "../store/runs.js";
import { insertTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";

export interface TriggerRunCommand {
  readonly tenantId: string;
  readonly workflow: string;
  readonly queue: string;
  readonly input: JsonValue;
  readonly idempotencyKey: string | undefined;
  /** Runs sharing a key run at most its concurrency limit at once (F10). */
  readonly concurrencyKey?: string | undefined;
}

export interface TriggerRunResult {
  readonly runId: string;
  /** False when the idempotency key returned an earlier run. */
  readonly created: boolean;
}

/** Creates a run and its first task, or returns the run an idempotency key already holds. */
export async function triggerRun(sql: Sql, command: TriggerRunCommand): Promise<TriggerRunResult> {
  const { tenantId, workflow, queue, input, idempotencyKey, concurrencyKey } = command;

  return withTransaction(sql, async (tx) => {
    let reservedId: string | undefined;
    if (idempotencyKey !== undefined) {
      const claim = await claimIdempotencyKey(tx, {
        tenantId,
        workflow,
        key: idempotencyKey,
        input,
      });
      if (claim.kind === "existing") {
        if (!claim.sameInput) throw new IdempotencyConflictError();
        return { runId: claim.runId, created: false };
      }
      reservedId = claim.runId;
    }

    const runId = await insertRun(tx, {
      id: reservedId,
      tenantId,
      workflow,
      input,
      idempotencyKey,
      concurrencyKey,
      queue,
    });
    await insertTask(tx, { runId, queue, tenantId, workflow, concurrencyKey });
    return { runId, created: true };
  });
}
