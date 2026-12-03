import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LeaseLostError } from "../../src/domain/errors.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import { claimTasksForWorker, type TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { completeTask, type CompleteTaskCommand } from "../../src/services/complete-task.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { releaseExpiredLeases } from "../../src/store/tasks.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const LEASE_MS = 30_000;

/** A run on a queue of its own, claimed by `workerId`, so tests cannot see each other's tasks. */
async function claimedRun(workerId = "worker-1"): Promise<TaskAssignment> {
  const queue = `q-${randomUUID()}`;
  await triggerRun(db.sql, {
    tenantId: "t",
    workflow: "w",
    queue,
    input: { topic: "fencing" },
    idempotencyKey: undefined,
  });
  return claimAgain(queue, workerId);
}

async function claimAgain(queue: string, workerId: string): Promise<TaskAssignment> {
  const [task] = await claimAssignments(
    db.sql,
    { workerId, queue, workflows: ["w"], maxTasks: 1 },
    LEASE_MS,
  );
  if (task === undefined) throw new Error(`nothing to claim on ${queue}`);
  return task;
}

async function queueOf(runId: string): Promise<string> {
  const [row] = await db.sql<{ queue: string }[]>`SELECT queue FROM tasks WHERE run_id = ${runId}`;
  if (row === undefined) throw new Error("run has no task");
  return row.queue;
}

async function expireLease(runId: string): Promise<void> {
  await db.sql`
    UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${runId}`;
}

function completion(task: TaskAssignment, overrides: Partial<CompleteTaskCommand> = {}) {
  return {
    taskId: task.taskId,
    workerId: "worker-1",
    attempt: task.attempt,
    output: { done: true },
    ...overrides,
  };
}

async function runState(runId: string) {
  const [run] = await db.sql<{ status: string; output: unknown }[]>`
    SELECT status, output FROM runs WHERE id = ${runId}`;
  const tasks = await db.sql`SELECT 1 FROM tasks WHERE run_id = ${runId}`;
  return { ...run, taskCount: tasks.length };
}

async function fencedCount(metrics: EngineMetrics): Promise<number> {
  const metric = await metrics.fencedCompletions.get();
  return metric.values[0]?.value ?? 0;
}

describe("claimTasksForWorker", () => {
  it("leases the task to the worker and returns the run's input", async () => {
    const task = await claimedRun("worker-7");

    expect(task).toMatchObject({ workflow: "w", tenantId: "t", attempt: 1 });
    expect(task.input).toEqual({ topic: "fencing" });
    const [row] = await db.sql`SELECT lease_owner FROM tasks WHERE id = ${task.taskId}::bigint`;
    expect(row).toEqual({ lease_owner: "worker-7" });
  });

  it("returns nothing when nothing is runnable", async () => {
    await expect(
      claimTasksForWorker(
        db.sql,
        { workerId: "w1", queue: `q-${randomUUID()}`, workflows: ["w"], maxTasks: 10 },
        LEASE_MS,
      ),
    ).resolves.toEqual({ tasks: [], lastTenant: "", sawEveryTenant: true });
  });
});

describe("completeTask", () => {
  it("marks the run succeeded with its output and removes its task", async () => {
    const task = await claimedRun();
    const metrics = createMetrics();

    const result = await completeTask({ sql: db.sql, metrics }, completion(task));

    expect(result.runId).toBe(task.runId);
    expect(await runState(task.runId)).toEqual({
      status: "succeeded",
      output: { done: true },
      taskCount: 0,
    });
    expect(await fencedCount(metrics)).toBe(0);
  });

  it("stores a JSON null output", async () => {
    const task = await claimedRun();

    await completeTask(
      { sql: db.sql, metrics: createMetrics() },
      completion(task, { output: null }),
    );

    expect(await runState(task.runId)).toMatchObject({ status: "succeeded", output: null });
  });

  it.each([
    ["another worker", { workerId: "worker-2" }],
    ["a wrong attempt", { attempt: 2 }],
  ])("rejects and counts a completion from %s, changing nothing", async (_, overrides) => {
    const task = await claimedRun();
    const metrics = createMetrics();

    await expect(
      completeTask({ sql: db.sql, metrics }, completion(task, overrides)),
    ).rejects.toBeInstanceOf(LeaseLostError);

    expect(await runState(task.runId)).toEqual({ status: "queued", output: null, taskCount: 1 });
    expect(await fencedCount(metrics)).toBe(1);
  });

  it("rejects a completion from a worker whose lease expired, before any reaper runs", async () => {
    const task = await claimedRun();
    await expireLease(task.runId);
    const metrics = createMetrics();

    await expect(completeTask({ sql: db.sql, metrics }, completion(task))).rejects.toBeInstanceOf(
      LeaseLostError,
    );

    expect(await runState(task.runId)).toMatchObject({ status: "queued", taskCount: 1 });
    expect(await fencedCount(metrics)).toBe(1);
  });

  it("rejects a zombie whose task was reclaimed, and accepts the worker that replaced it", async () => {
    const zombie = await claimedRun("worker-1");
    await expireLease(zombie.runId);
    await releaseExpiredLeases(db.sql, 1000);
    const replacement = await claimAgain(await queueOf(zombie.runId), "worker-2");
    const metrics = createMetrics();
    const deps = { sql: db.sql, metrics };

    await expect(
      completeTask(deps, completion(zombie, { output: "zombie" })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await completeTask(
      deps,
      completion(replacement, { workerId: "worker-2", output: "replacement" }),
    );

    expect(replacement.attempt).toBe(zombie.attempt + 1);
    expect(await runState(zombie.runId)).toEqual({
      status: "succeeded",
      output: "replacement",
      taskCount: 0,
    });
    expect(await fencedCount(metrics)).toBe(1);
  });

  it("rejects a zombie that reclaims under its own name: the attempt still fences it", async () => {
    const first = await claimedRun("worker-1");
    await expireLease(first.runId);
    await releaseExpiredLeases(db.sql, 1000);
    await claimAgain(await queueOf(first.runId), "worker-1");

    await expect(
      completeTask({ sql: db.sql, metrics: createMetrics() }, completion(first)),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it("rejects a second completion of a finished run without changing its output", async () => {
    const task = await claimedRun();
    const deps = { sql: db.sql, metrics: createMetrics() };
    await completeTask(deps, completion(task, { output: "first" }));

    await expect(completeTask(deps, completion(task, { output: "second" }))).rejects.toBeInstanceOf(
      LeaseLostError,
    );

    expect(await runState(task.runId)).toMatchObject({ status: "succeeded", output: "first" });
  });

  it("rejects a task id that does not exist", async () => {
    await expect(
      completeTask(
        { sql: db.sql, metrics: createMetrics() },
        { taskId: "9223372036854775807", workerId: "worker-1", attempt: 1, output: 1 },
      ),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it("rolls the task delete back when the run cannot succeed, so the two never disagree", async () => {
    const task = await claimedRun();
    // Unreachable through the API: cancelling a run will delete its task in the same
    // transaction. Forced here to prove the delete and the run update commit together.
    await db.sql`UPDATE runs SET status = 'cancelled' WHERE id = ${task.runId}`;

    await expect(
      completeTask({ sql: db.sql, metrics: createMetrics() }, completion(task)),
    ).rejects.toThrow(/cannot succeed/);

    expect(await runState(task.runId)).toEqual({
      status: "cancelled",
      output: null,
      taskCount: 1,
    });
  });
});
