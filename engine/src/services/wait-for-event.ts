import type { Sql } from "postgres";
import { LeaseLostError } from "../domain/errors.js";
import type { JsonValue } from "../domain/json.js";
import type { EngineMetrics } from "../observability/metrics.js";
import { findUndeliveredEvent, insertDelivery, lockEventName } from "../store/events.js";
import { markRunParked, markRunRunning } from "../store/runs.js";
import { insertStep } from "../store/steps.js";
import { deleteTask, recordProgress, rescheduleTask } from "../store/tasks.js";
import { withTransaction } from "../store/transaction.js";
import { insertEventWait } from "../store/waits.js";
import { lockForNextStep } from "./next-step.js";

export interface WaitForEventCommand {
  readonly taskId: string;
  readonly workerId: string;
  /** The fencing token the claim returned. */
  readonly attempt: number;
  readonly seq: number;
  readonly name: string;
  readonly eventName: string;
  /** A JSON object an event's payload must contain. */
  readonly match: JsonValue;
  readonly timeoutMs: number;
}

export interface WaitForEventDeps {
  readonly sql: Sql;
  readonly metrics: EngineMetrics;
  /** Used only to restart the lease clock before the task is released. */
  readonly leaseMs: number;
  /**
   * Told the run's queue after the commit when the lease this ended had a concurrency key,
   * so a stream waiting on that key's limit hears that a slot came free (D103).
   */
  readonly slotFreed?: (queue: string) => void;
}

/** `received`: an event had already arrived and is recorded; `waiting`: the run is parked. */
export type WaitOutcome = "received" | "waiting";

/**
 * Starts a wait for an event (F9), in one transaction (invariant 3). Fences the lease and
 * takes the event name's lock, so an event sent at the same moment is either seen here or
 * sees this wait (D84). If a matching event arrived since the run started and the run has
 * not taken it, the wait's step is recorded with it and the task goes straight back to the
 * queue; otherwise the task is given up and the run waits until an event or the timeout
 * ends the wait. Either way the worker stops the run and the next attempt replays the step.
 *
 * Not idempotent, like a sleep: the first copy releases the task, so a resent copy gets
 * LEASE_LOST.
 */
export async function waitForEvent(
  deps: WaitForEventDeps,
  command: WaitForEventCommand,
): Promise<WaitOutcome> {
  try {
    const { outcome, locked } = await withTransaction(deps.sql, async (tx) => {
      const locked = await lockForNextStep(tx, command);
      const { runId, tenantId } = locked;
      await lockEventName(tx, tenantId, command.eventName);

      const early = await findUndeliveredEvent(tx, {
        runId,
        tenantId,
        name: command.eventName,
        match: command.match,
      });
      if (early !== undefined) {
        await insertDelivery(tx, runId, early.id);
        await insertStep(tx, {
          runId,
          kind: "wait_event",
          seq: command.seq,
          name: command.name,
          output: early.payload,
          durationMs: 0,
        });
        await markRunRunning(tx, runId);
        // Progress resets the retry counts; then the task is free for the next claim.
        await recordProgress(tx, command.taskId, deps.leaseMs);
        await rescheduleTask(tx, command.taskId, 0, 0);
        return { outcome: "received" as const, locked };
      }

      await deleteTask(tx, command.taskId);
      await insertEventWait(tx, {
        ...locked,
        seq: command.seq,
        stepName: command.name,
        eventName: command.eventName,
        match: command.match,
        timeoutMs: command.timeoutMs,
      });
      if (!(await markRunParked(tx, runId, "waiting"))) {
        throw new Error(`run ${runId} has a task but cannot move to waiting`);
      }
      return { outcome: "waiting" as const, locked };
    });
    // Either way the lease ended: the task went back to the queue or away.
    if (locked.concurrencyKey !== null) deps.slotFreed?.(locked.queue);
    return outcome;
  } catch (error) {
    if (error instanceof LeaseLostError) deps.metrics.fencedCompletions.inc();
    throw error;
  }
}
