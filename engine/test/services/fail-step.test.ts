import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InvalidArgumentError, LeaseLostError } from "../../src/domain/errors.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { failStep, type FailStepCommand } from "../../src/services/fail-step.js";
import { reportStep } from "../../src/services/report-step.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const LEASE_MS = 30_000;
/** Mid-range draws make delays predictable: half the ceiling. */
const half = () => 0.5;

function deps(metrics: EngineMetrics = createMetrics(), baseMs = 1000) {
  return {
    sql: db.sql,
    metrics,
    retry: { baseMs, capMs: 600_000 },
    random: half,
  };
}

async function claimedRun(workerId = "worker-1") {
  const queue = `q-${randomUUID()}`;
  const { runId } = await triggerRun(db.sql, {
    tenantId: "t",
    workflow: "w",
    queue,
    input: {},
    idempotencyKey: undefined,
  });
  const task = await claimNow(queue, workerId);
  return { queue, runId, task };
}

/** Claims the queue's task, making a rescheduled one due first. */
async function claimNow(queue: string, workerId = "worker-1"): Promise<TaskAssignment> {
  await db.sql`UPDATE tasks SET run_after = now() WHERE queue = ${queue} AND lease_owner IS NULL`;
  const [task] = await claimAssignments(
    db.sql,
    { workerId, queue, workflows: ["w"], maxTasks: 1 },
    LEASE_MS,
  );
  if (task === undefined) throw new Error("nothing to claim");
  return task;
}

function failure(task: TaskAssignment, overrides: Partial<FailStepCommand> = {}): FailStepCommand {
  return {
    taskId: task.taskId,
    workerId: "worker-1",
    attempt: task.attempt,
    seq: 0,
    name: "call-model",
    error: { type: "RateLimitError", message: "429 from the provider" },
    retryable: true,
    maxAttempts: 3,
    durationMs: 250,
    ...overrides,
  };
}

async function taskOf(runId: string) {
  const [row] = await db.sql<{ owner: string | null; stepFailures: number; dueInMs: number }[]>`
    SELECT lease_owner AS owner, step_failures AS "stepFailures",
           (extract(epoch FROM run_after - now()) * 1000)::int AS "dueInMs"
    FROM tasks WHERE run_id = ${runId}`;
  return row;
}

async function runOf(runId: string) {
  const [row] = await db.sql<{ status: string; error: unknown }[]>`
    SELECT status, error FROM runs WHERE id = ${runId}`;
  return row;
}

async function attemptsOf(runId: string) {
  return db.sql<{ seq: number; failure: number; error: unknown; tookMs: number }[]>`
    SELECT seq, failure, error,
           (extract(epoch FROM finished_at - started_at) * 1000)::int AS "tookMs"
    FROM step_attempts WHERE run_id = ${runId} ORDER BY seq, failure`;
}

async function count(metrics: EngineMetrics, name: "stepFailures" | "fencedCompletions") {
  const metric = await metrics[name].get();
  return metric.values.reduce((sum, v) => sum + v.value, 0);
}

describe("failStep", () => {
  it("records the failed attempt and gives the task back to run again after a backoff", async () => {
    const { runId, task } = await claimedRun();
    const metrics = createMetrics();

    const outcome = await failStep(deps(metrics), failure(task));

    expect(outcome).toEqual({ kind: "retry", delayMs: 500 });
    expect(await attemptsOf(runId)).toEqual([
      {
        seq: 0,
        failure: 1,
        error: { name: "call-model", type: "RateLimitError", message: "429 from the provider" },
        tookMs: 250,
      },
    ]);
    const queued = await taskOf(runId);
    expect(queued).toMatchObject({ owner: null, stepFailures: 1 });
    // Due on the database clock: about the 500 ms drawn, minus the time this test took.
    expect(queued?.dueInMs).toBeGreaterThan(300);
    expect(queued?.dueInMs).toBeLessThanOrEqual(500);
    expect((await runOf(runId))?.status).toBe("queued");
    expect(await count(metrics, "stepFailures")).toBe(1);
  });

  it("is not claimable until the backoff has passed", async () => {
    const { queue, task } = await claimedRun();
    await failStep(deps(), failure(task));

    const early = await claimAssignments(
      db.sql,
      { workerId: "worker-2", queue, workflows: ["w"], maxTasks: 1 },
      LEASE_MS,
    );

    expect(early).toEqual([]);
  });

  it("counts consecutive failures of a step and doubles the backoff ceiling each time", async () => {
    const { queue, runId, task } = await claimedRun();

    const first = await failStep(deps(), failure(task, { maxAttempts: 5 }));
    const again = await claimNow(queue);
    const second = await failStep(deps(), failure(again, { maxAttempts: 5 }));

    expect([first, second]).toEqual([
      { kind: "retry", delayMs: 500 },
      { kind: "retry", delayMs: 1000 },
    ]);
    expect((await attemptsOf(runId)).map((a) => a.failure)).toEqual([1, 2]);
    expect((await taskOf(runId))?.stepFailures).toBe(2);
  });

  it("starts the count over once a step is recorded", async () => {
    const { queue, runId, task } = await claimedRun();
    await failStep(deps(), failure(task));
    const again = await claimNow(queue);
    await reportStep(
      { sql: db.sql, metrics: createMetrics(), leaseMs: LEASE_MS, llmPrices: new Map() },
      {
        taskId: again.taskId,
        workerId: "worker-1",
        attempt: again.attempt,
        seq: 0,
        name: "call-model",
        output: "ok",
        durationMs: 1,
      },
    );
    expect((await taskOf(runId))?.stepFailures).toBe(0);

    const outcome = await failStep(deps(), failure(again, { seq: 1, name: "next" }));

    expect(outcome).toEqual({ kind: "retry", delayMs: 500 });
    expect((await attemptsOf(runId)).map((a) => [a.seq, a.failure])).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });

  it("fails the run once the step has used its attempts, and removes the task", async () => {
    const { queue, runId, task } = await claimedRun();
    await failStep(deps(), failure(task, { maxAttempts: 2 }));
    const again = await claimNow(queue);

    const outcome = await failStep(deps(), failure(again, { maxAttempts: 2 }));

    expect(outcome).toEqual({ kind: "failed", reason: "attempts_exhausted" });
    expect(await taskOf(runId)).toBeUndefined();
    expect(await runOf(runId)).toEqual({
      status: "failed",
      error: {
        reason: "attempts_exhausted",
        step: { seq: 0, name: "call-model" },
        attempts: 2,
        error: { type: "RateLimitError", message: "429 from the provider" },
      },
    });
  });

  it("fails the run at once on a non-retryable error", async () => {
    const { runId, task } = await claimedRun();

    const outcome = await failStep(
      deps(),
      failure(task, {
        retryable: false,
        maxAttempts: 10,
        error: { type: "ValidationError", message: "the plan has no queries" },
      }),
    );

    expect(outcome).toEqual({ kind: "failed", reason: "non_retryable" });
    expect(await runOf(runId)).toMatchObject({
      status: "failed",
      error: { reason: "non_retryable", attempts: 1 },
    });
    expect(await attemptsOf(runId)).toHaveLength(1);
  });

  it("rejects a failure from a worker that lost its lease, recording nothing", async () => {
    const { runId, task } = await claimedRun();
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${runId}`;
    const metrics = createMetrics();

    await expect(failStep(deps(metrics), failure(task))).rejects.toThrow(LeaseLostError);

    expect(await attemptsOf(runId)).toEqual([]);
    expect(await count(metrics, "fencedCompletions")).toBe(1);
    expect(await count(metrics, "stepFailures")).toBe(0);
  });

  it("answers a resent failure with LEASE_LOST: the first copy released the task", async () => {
    const { runId, task } = await claimedRun();
    await failStep(deps(), failure(task));

    await expect(failStep(deps(), failure(task))).rejects.toThrow(LeaseLostError);
    expect(await attemptsOf(runId)).toHaveLength(1);
  });

  it("rejects a failure for any step but the next one", async () => {
    const { runId, task } = await claimedRun();
    await reportStep(
      { sql: db.sql, metrics: createMetrics(), leaseMs: LEASE_MS, llmPrices: new Map() },
      {
        taskId: task.taskId,
        workerId: "worker-1",
        attempt: task.attempt,
        seq: 0,
        name: "a",
        output: 1,
        durationMs: 1,
      },
    );

    await expect(failStep(deps(), failure(task, { seq: 0 }))).rejects.toThrow(InvalidArgumentError);
    await expect(failStep(deps(), failure(task, { seq: 2 }))).rejects.toThrow(
      "step 1 is the next step",
    );
    expect(await attemptsOf(runId)).toEqual([]);
    expect((await taskOf(runId))?.owner).toBe("worker-1");
  });

  it("records one failure when many copies of it race", async () => {
    const { runId, task } = await claimedRun();

    const results = await Promise.allSettled(
      Array.from({ length: 16 }, () => failStep(deps(), failure(task))),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason).toBeInstanceOf(LeaseLostError);
    }
    expect(await attemptsOf(runId)).toHaveLength(1);
  });

  it("lets exactly one of a step report and a failure for the same step win", async () => {
    for (let i = 0; i < 20; i++) {
      const { runId, task } = await claimedRun();
      const [report, failed] = await Promise.allSettled([
        reportStep(
          { sql: db.sql, metrics: createMetrics(), leaseMs: LEASE_MS, llmPrices: new Map() },
          {
            taskId: task.taskId,
            workerId: "worker-1",
            attempt: task.attempt,
            seq: 0,
            name: "call-model",
            output: "ok",
            durationMs: 1,
          },
        ),
        failStep(deps(), failure(task)),
      ]);

      const steps = await db.sql`SELECT 1 FROM steps WHERE run_id = ${runId}`;
      const attempts = await attemptsOf(runId);
      if (report.status === "fulfilled" && failed.status === "rejected") {
        // The step was recorded first; the failure then named a recorded step.
        expect(failed.reason).toBeInstanceOf(InvalidArgumentError);
        expect([steps.length, attempts.length]).toEqual([1, 0]);
      } else {
        // The failure released the task first; the report then lost the lease.
        expect(failed.status).toBe("fulfilled");
        expect(report.status === "rejected" && report.reason instanceof LeaseLostError).toBe(true);
        expect([steps.length, attempts.length]).toEqual([0, 1]);
      }
    }
  });
});
