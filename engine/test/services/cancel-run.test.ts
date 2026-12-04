import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LeaseLostError, RunNotFoundError } from "../../src/domain/errors.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import { cancelRun } from "../../src/services/cancel-run.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { completeTask } from "../../src/services/complete-task.js";
import { reportStep } from "../../src/services/report-step.js";
import { sendEvent } from "../../src/services/send-event.js";
import { sleepRun } from "../../src/services/sleep-run.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { waitForEvent } from "../../src/services/wait-for-event.js";
import { setConcurrencyLimit } from "../../src/store/limits.js";
import { insertEvent, lockEventName, resolveWaits } from "../../src/store/events.js";
import { wakeDueWaits } from "../../src/store/waits.js";
import { waitFor } from "../support/wait.js";
import { claimAssignments } from "../support/claim.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const LEASE_MS = 30_000;

async function trigger(queue: string, tenantId = "t", concurrencyKey?: string): Promise<string> {
  const { runId } = await triggerRun(db.sql, {
    tenantId,
    workflow: "w",
    queue,
    input: {},
    idempotencyKey: undefined,
    concurrencyKey,
  });
  return runId;
}

async function claimAll(queue: string, workerId = "worker-1"): Promise<TaskAssignment[]> {
  return claimAssignments(db.sql, { workerId, queue, workflows: ["w"], maxTasks: 1000 }, LEASE_MS);
}

/** What is left of a run: its status, and whether a task or wait still points at it. */
async function state(runId: string) {
  const [row] = await db.sql<{ status: string; tasks: number; waits: number }[]>`
    SELECT status,
           (SELECT count(*)::int FROM tasks WHERE run_id = r.id) AS tasks,
           (SELECT count(*)::int FROM waits WHERE run_id = r.id) AS waits
    FROM runs r WHERE id = ${runId}`;
  return row;
}

async function cancelledCount(metrics: EngineMetrics): Promise<number> {
  return (await metrics.runsCancelled.get()).values[0]?.value ?? 0;
}

describe("cancelling a run", () => {
  it("cancels a queued run once, removing its task, and reports a repeat as already cancelled", async () => {
    const runId = await trigger(`q-${randomUUID()}`);
    const metrics = createMetrics();

    const first = await cancelRun({ sql: db.sql, metrics }, runId);
    const again = await cancelRun({ sql: db.sql, metrics }, runId);

    expect(first).toEqual({ cancelled: true, status: "cancelled" });
    expect(again).toEqual({ cancelled: false, status: "cancelled" });
    expect(await state(runId)).toEqual({ status: "cancelled", tasks: 0, waits: 0 });
    expect(await cancelledCount(metrics)).toBe(1);
  });

  it("stops a run a worker holds: its next report and its completion are fenced", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue);
    const [task] = await claimAll(queue);
    if (task === undefined) throw new Error("nothing claimed");
    const metrics = createMetrics();

    await cancelRun({ sql: db.sql, metrics }, runId);
    const lease = { taskId: task.taskId, workerId: "worker-1", attempt: task.attempt };

    await expect(
      reportStep(
        { sql: db.sql, metrics, leaseMs: LEASE_MS, llmPrices: new Map() },
        { ...lease, seq: 0, name: "s", output: 1, durationMs: 1 },
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await expect(
      completeTask({ sql: db.sql, metrics }, { ...lease, output: 1 }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(await state(runId)).toEqual({ status: "cancelled", tasks: 0, waits: 0 });
  });

  it("cancels a sleeping run, which the waker then never wakes", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue);
    const [task] = await claimAll(queue);
    if (task === undefined) throw new Error("nothing claimed");
    await sleepRun(
      { sql: db.sql, metrics: createMetrics() },
      {
        taskId: task.taskId,
        workerId: "worker-1",
        attempt: task.attempt,
        seq: 0,
        name: "nap",
        durationMs: 0,
      },
    );

    await cancelRun({ sql: db.sql, metrics: createMetrics() }, runId);
    const woken = await wakeDueWaits(db.sql, 1000);

    expect(woken).not.toContain(runId);
    expect(await state(runId)).toEqual({ status: "cancelled", tasks: 0, waits: 0 });
  });

  it("leaves a finished run alone and refuses an unknown one", async () => {
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue);
    const [task] = await claimAll(queue);
    if (task === undefined) throw new Error("nothing claimed");
    await completeTask(
      { sql: db.sql, metrics: createMetrics() },
      { taskId: task.taskId, workerId: "worker-1", attempt: task.attempt, output: 1 },
    );

    expect(await cancelRun({ sql: db.sql, metrics: createMetrics() }, runId)).toEqual({
      cancelled: false,
      status: "succeeded",
    });
    await expect(
      cancelRun({ sql: db.sql, metrics: createMetrics() }, randomUUID()),
    ).rejects.toBeInstanceOf(RunNotFoundError);
  });

  it("frees the run's slot under a concurrency limit and says which queue", async () => {
    const queue = `q-${randomUUID()}`;
    const key = `k-${randomUUID()}`;
    await setConcurrencyLimit(db.sql, key, 1);
    const runId = await trigger(queue, "t", key);
    await claimAll(queue);
    const freed: string[] = [];

    await cancelRun(
      { sql: db.sql, metrics: createMetrics(), slotFreed: (q) => freed.push(q) },
      runId,
    );

    expect(freed).toEqual([queue]);
  });
});

describe("cancelling while other writers race", () => {
  it("removes the task an event queued while the cancel waited for the event's commit", async () => {
    const tenantId = `t-${randomUUID()}`;
    const queue = `q-${randomUUID()}`;
    const runId = await trigger(queue, tenantId);
    const [task] = await claimAll(queue);
    if (task === undefined) throw new Error("nothing claimed");
    const metrics = createMetrics();
    await waitForEvent(
      { sql: db.sql, metrics, leaseMs: LEASE_MS },
      {
        taskId: task.taskId,
        workerId: "worker-1",
        attempt: task.attempt,
        seq: 0,
        name: "(wait:go)",
        eventName: "go",
        match: {},
        timeoutMs: 3_600_000,
      },
    );

    // The event's transaction resolves the wait (a new task, the run queued) and holds its
    // commit until the cancel has looked for a task, found none yet, and is waiting on the
    // wait row the event locked: the interleaving that leaves a task behind if the cancel
    // does not look again after marking the run.
    let cancelling: Promise<unknown> | undefined;
    await db.sql.begin(async (tx) => {
      await lockEventName(tx, tenantId, "go");
      const event = { tenantId, name: "go", payload: {} };
      const eventId = await insertEvent(tx, event);
      expect(await resolveWaits(tx, { id: eventId, ...event })).toEqual([runId]);
      cancelling = cancelRun({ sql: db.sql, metrics }, runId);
      await waitFor(async () => {
        const [row] = await db.sql<{ blocked: number }[]>`
          SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE 'DELETE FROM waits%'`;
        return (row?.blocked ?? 0) > 0;
      }, "the cancel to wait for the event's lock");
    });
    await cancelling;

    expect(await state(runId)).toEqual({ status: "cancelled", tasks: 0, waits: 0 });
  });

  it("lets a cancel and a completion of the same run each win or lose cleanly", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await Promise.all(Array.from({ length: 48 }, () => trigger(queue)));
    const tasks = await claimAll(queue);
    const metrics = createMetrics();

    const outcomes = await Promise.all(
      tasks.map(async (task) => {
        const [cancel, complete] = await Promise.allSettled([
          cancelRun({ sql: db.sql, metrics }, task.runId),
          completeTask(
            { sql: db.sql, metrics },
            { taskId: task.taskId, workerId: "worker-1", attempt: task.attempt, output: 1 },
          ),
        ]);
        return { runId: task.runId, cancel, complete };
      }),
    );

    expect(tasks).toHaveLength(runIds.length);
    for (const { runId, cancel, complete } of outcomes) {
      const after = await state(runId);
      expect(after?.tasks).toBe(0);
      if (cancel.status === "rejected") throw cancel.reason;
      if (cancel.value.cancelled) {
        // The cancel got the task first: the completion found no lease.
        expect(complete.status).toBe("rejected");
        if (complete.status === "rejected") expect(complete.reason).toBeInstanceOf(LeaseLostError);
        expect(after?.status).toBe("cancelled");
      } else {
        expect(complete.status).toBe("fulfilled");
        expect(cancel.value.status).toBe("succeeded");
        expect(after?.status).toBe("succeeded");
      }
    }
  });

  it("leaves no task behind when an event resumes the run while it is being cancelled", async () => {
    const tenantId = `t-${randomUUID()}`;
    const queue = `q-${randomUUID()}`;
    const runIds = await Promise.all(Array.from({ length: 48 }, () => trigger(queue, tenantId)));
    const tasks = await claimAll(queue);
    const metrics = createMetrics();
    await Promise.all(
      tasks.map((task) =>
        waitForEvent(
          { sql: db.sql, metrics, leaseMs: LEASE_MS },
          {
            taskId: task.taskId,
            workerId: "worker-1",
            attempt: task.attempt,
            seq: 0,
            name: "(wait:go)",
            eventName: "go",
            match: { runId: task.runId },
            timeoutMs: 3_600_000,
          },
        ),
      ),
    );

    // Each run's event and its cancel are sent together: the event queues the run (a new
    // task) in the same instant as the cancel removes what the run has.
    await Promise.all(
      runIds.map((runId) =>
        Promise.all([
          cancelRun({ sql: db.sql, metrics }, runId),
          sendEvent(db.sql, { tenantId, name: "go", payload: { runId } }),
        ]),
      ),
    );

    for (const runId of runIds) {
      const after = await state(runId);
      expect(after?.status).toBe("cancelled");
      expect({ runId, tasks: after?.tasks, waits: after?.waits }).toEqual({
        runId,
        tasks: 0,
        waits: 0,
      });
    }
  });
});
