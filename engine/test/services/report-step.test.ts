import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  InvalidArgumentError,
  LeaseLostError,
  StepMismatchError,
} from "../../src/domain/errors.js";
import { createMetrics, type EngineMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { completeTask } from "../../src/services/complete-task.js";
import { reportStep, type ReportStepCommand } from "../../src/services/report-step.js";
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

function deps(metrics: EngineMetrics = createMetrics()) {
  return { sql: db.sql, metrics, leaseMs: LEASE_MS, llmPrices: new Map() };
}

async function trigger(queue: string): Promise<string> {
  const { runId } = await triggerRun(db.sql, {
    tenantId: "t",
    workflow: "w",
    queue,
    input: { topic: "journals" },
    idempotencyKey: undefined,
  });
  return runId;
}

async function claim(queue: string, workerId = "worker-1"): Promise<TaskAssignment[]> {
  return claimAssignments(db.sql, { workerId, queue, workflows: ["w"], maxTasks: 10 }, LEASE_MS);
}

async function claimedRun(workerId = "worker-1") {
  const queue = `q-${randomUUID()}`;
  await trigger(queue);
  const [task] = await claim(queue, workerId);
  if (task === undefined) throw new Error("nothing to claim");
  return { queue, task };
}

function step(
  task: TaskAssignment,
  seq: number,
  overrides: Partial<ReportStepCommand> = {},
): ReportStepCommand {
  return {
    taskId: task.taskId,
    workerId: "worker-1",
    attempt: task.attempt,
    seq,
    name: `step-${String(seq)}`,
    output: { result: seq },
    durationMs: 1500,
    ...overrides,
  };
}

async function journal(runId: string) {
  return db.sql<{ seq: number; name: string; output: unknown }[]>`
    SELECT seq, name, output FROM steps WHERE run_id = ${runId} ORDER BY seq`;
}

async function expireAndReclaim(queue: string, runId: string, workerId: string) {
  await db.sql`
    UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE run_id = ${runId}`;
  await releaseExpiredLeases(db.sql, 1000);
  const [task] = await claim(queue, workerId);
  if (task === undefined) throw new Error("nothing to reclaim");
  return task;
}

async function fencedCount(metrics: EngineMetrics): Promise<number> {
  const metric = await metrics.fencedCompletions.get();
  return metric.values[0]?.value ?? 0;
}

describe("reportStep", () => {
  it("starts the retry counts over: a recorded step is progress", async () => {
    const { task } = await claimedRun();
    await db.sql`
      UPDATE tasks SET step_failures = 2, lease_expiries = 4 WHERE id = ${task.taskId}::bigint`;

    await reportStep(deps(), step(task, 0));

    const [row] = await db.sql<{ stepFailures: number; leaseExpiries: number }[]>`
      SELECT step_failures AS "stepFailures", lease_expiries AS "leaseExpiries"
      FROM tasks WHERE id = ${task.taskId}::bigint`;
    expect(row).toEqual({ stepFailures: 0, leaseExpiries: 0 });
  });

  it("does not count a repeated report as progress", async () => {
    const { task } = await claimedRun();
    await reportStep(deps(), step(task, 0));
    await db.sql`
      UPDATE tasks SET lease_expiries = 4 WHERE id = ${task.taskId}::bigint`;

    await reportStep(deps(), step(task, 0));

    const [row] = await db.sql<{ leaseExpiries: number }[]>`
      SELECT lease_expiries AS "leaseExpiries" FROM tasks WHERE id = ${task.taskId}::bigint`;
    expect(row).toEqual({ leaseExpiries: 4 });
  });

  it("records the step, marks the run running and extends the lease, in one transaction", async () => {
    const { task } = await claimedRun();
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() + interval '1 second' WHERE id = ${task.taskId}::bigint`;

    const result = await reportStep(deps(), step(task, 0));

    expect(result).toEqual({ recorded: true });
    const [row] = await db.sql<
      {
        name: string;
        kind: string;
        status: string;
        output: unknown;
        attempts: number;
        tookMs: number;
      }[]
    >`
      SELECT name, kind, status, output, attempts,
             extract(epoch FROM finished_at - started_at)::float * 1000 AS "tookMs"
      FROM steps WHERE run_id = ${task.runId} AND seq = 0`;
    expect(row).toMatchObject({
      name: "step-0",
      kind: "run",
      status: "succeeded",
      output: { result: 0 },
      attempts: 1,
    });
    expect(row?.tookMs).toBeCloseTo(1500, 0);
    const [run] = await db.sql`SELECT status FROM runs WHERE id = ${task.runId}`;
    expect(run).toEqual({ status: "running" });
    const [lease] = await db.sql<{ secondsLeft: number }[]>`
      SELECT extract(epoch FROM lease_expires_at - now())::float AS "secondsLeft"
      FROM tasks WHERE id = ${task.taskId}::bigint`;
    expect(lease?.secondsLeft).toBeGreaterThan(25);
  });

  it("records consecutive steps in order and stores a JSON null output", async () => {
    const { task } = await claimedRun();

    await reportStep(deps(), step(task, 0));
    await reportStep(deps(), step(task, 1, { output: null }));
    await reportStep(deps(), step(task, 2));

    expect(await journal(task.runId)).toEqual([
      { seq: 0, name: "step-0", output: { result: 0 } },
      { seq: 1, name: "step-1", output: null },
      { seq: 2, name: "step-2", output: { result: 2 } },
    ]);
  });

  it("acknowledges a repeated report without changing the recorded output", async () => {
    const { task } = await claimedRun();
    await reportStep(deps(), step(task, 0, { output: "first" }));

    const repeat = await reportStep(deps(), step(task, 0, { output: "second" }));

    expect(repeat).toEqual({ recorded: false });
    expect(await journal(task.runId)).toEqual([{ seq: 0, name: "step-0", output: "first" }]);
  });

  it("rejects a different step at a recorded position, changing nothing", async () => {
    const { task } = await claimedRun();
    await reportStep(deps(), step(task, 0, { name: "plan" }));

    await expect(reportStep(deps(), step(task, 0, { name: "email" }))).rejects.toBeInstanceOf(
      StepMismatchError,
    );

    expect(await journal(task.runId)).toEqual([{ seq: 0, name: "plan", output: { result: 0 } }]);
  });

  it("rejects a step that skips ahead", async () => {
    const { task } = await claimedRun();
    await reportStep(deps(), step(task, 0));

    const error: unknown = await reportStep(deps(), step(task, 2)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect(String(error)).toMatch(/expected step 1/);
    expect(await journal(task.runId)).toHaveLength(1);
  });

  it.each([
    ["another worker", { workerId: "worker-2" }],
    ["a wrong attempt", { attempt: 2 }],
  ])("rejects and counts a report from %s, changing nothing", async (_, overrides) => {
    const { task } = await claimedRun();
    const metrics = createMetrics();

    await expect(reportStep(deps(metrics), step(task, 0, overrides))).rejects.toBeInstanceOf(
      LeaseLostError,
    );

    expect(await journal(task.runId)).toEqual([]);
    const [run] = await db.sql`SELECT status FROM runs WHERE id = ${task.runId}`;
    expect(run).toEqual({ status: "queued" });
    expect(await fencedCount(metrics)).toBe(1);
  });

  it("rejects a report from a worker whose lease expired, and does not revive the lease", async () => {
    const { task } = await claimedRun();
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE id = ${task.taskId}::bigint`;

    await expect(reportStep(deps(), step(task, 0))).rejects.toBeInstanceOf(LeaseLostError);

    const [lease] = await db.sql<{ expired: boolean }[]>`
      SELECT lease_expires_at <= now() AS expired FROM tasks WHERE id = ${task.taskId}::bigint`;
    expect(lease?.expired).toBe(true);
  });

  it("hands the journal to the next worker, which continues, while the zombie is rejected", async () => {
    const { queue, task: zombie } = await claimedRun("worker-1");
    await reportStep(deps(), step(zombie, 0));
    await reportStep(deps(), step(zombie, 1));

    const replacement = await expireAndReclaim(queue, zombie.runId, "worker-2");

    expect(replacement.journal).toEqual([
      { seq: 0, name: "step-0", output: { result: 0 } },
      { seq: 1, name: "step-1", output: { result: 1 } },
    ]);
    await expect(reportStep(deps(), step(zombie, 2))).rejects.toBeInstanceOf(LeaseLostError);
    await reportStep(deps(), step(replacement, 2, { workerId: "worker-2" }));
    await completeTask(
      { sql: db.sql, metrics: createMetrics() },
      { taskId: replacement.taskId, workerId: "worker-2", attempt: replacement.attempt, output: 1 },
    );
    expect((await journal(zombie.runId)).map((s) => s.seq)).toEqual([0, 1, 2]);
    const [run] = await db.sql`SELECT status FROM runs WHERE id = ${zombie.runId}`;
    expect(run).toEqual({ status: "succeeded" });
  });

  it("rejects a report after the run completed", async () => {
    const { task } = await claimedRun();
    await completeTask(
      { sql: db.sql, metrics: createMetrics() },
      { taskId: task.taskId, workerId: "worker-1", attempt: task.attempt, output: 1 },
    );

    await expect(reportStep(deps(), step(task, 0))).rejects.toBeInstanceOf(LeaseLostError);
  });
});

describe("claim journal", () => {
  it("gives each claimed run its own steps, in order, and none for a fresh run", async () => {
    const queue = `q-${randomUUID()}`;
    const first = await trigger(queue);
    const second = await trigger(queue);
    const fresh = await trigger(queue);
    const claimed = await claim(queue);
    const byRun = (id: string) => {
      const task = claimed.find((t) => t.runId === id);
      if (task === undefined) throw new Error("run not claimed");
      return task;
    };
    await reportStep(deps(), step(byRun(first), 0, { name: "a" }));
    await reportStep(deps(), step(byRun(first), 1, { name: "b" }));
    await reportStep(deps(), step(byRun(second), 0, { name: "c" }));
    await db.sql`
      UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE queue = ${queue}`;
    await releaseExpiredLeases(db.sql, 1000);

    const reclaimed = await claim(queue, "worker-2");

    const journals = new Map(reclaimed.map((t) => [t.runId, t.journal.map((s) => s.name)]));
    expect(journals).toEqual(
      new Map([
        [first, ["a", "b"]],
        [second, ["c"]],
        [fresh, []],
      ]),
    );
  });
});
