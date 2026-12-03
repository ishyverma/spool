import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LeaseLostError, StepMismatchError } from "../../src/domain/errors.js";
import { createMetrics } from "../../src/observability/metrics.js";
import type { TaskAssignment } from "../../src/services/claim-tasks.js";
import { claimAssignments } from "../support/claim.js";
import { completeTask } from "../../src/services/complete-task.js";
import { reportStep } from "../../src/services/report-step.js";
import { triggerRun } from "../../src/services/trigger-run.js";
import { releaseExpiredLeases } from "../../src/store/tasks.js";
import {
  isConnectionLoss,
  retryOnConnectionLoss,
  startBackendKiller,
  victimPool,
} from "../support/chaos.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const STEPS = 5;

async function seedRuns(queue: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const { runId } = await triggerRun(db.sql, {
      tenantId: "t",
      workflow: "w",
      queue,
      input: n,
      idempotencyKey: undefined,
    });
    ids.push(runId);
  }
  return ids;
}

async function claimAll(queue: string, count: number): Promise<TaskAssignment[]> {
  return claimAssignments(
    db.sql,
    { workerId: "worker", queue, workflows: ["w"], maxTasks: count },
    30_000,
  );
}

describe("concurrent reports of one step", () => {
  it("record one row when they agree, and acknowledge every copy", async () => {
    const queue = `q-${randomUUID()}`;
    await seedRuns(queue, 20);
    const tasks = await claimAll(queue, 20);
    const pool = victimPool(db.url, 40);
    const deps = { sql: pool, metrics: createMetrics(), leaseMs: 30_000, llmPrices: new Map() };

    const results = await Promise.all(
      tasks.flatMap((task) =>
        Array.from({ length: 16 }, () =>
          reportStep(deps, {
            taskId: task.taskId,
            workerId: "worker",
            attempt: task.attempt,
            seq: 0,
            name: "plan",
            output: task.runId,
            durationMs: 0,
          }).then((r) => ({ runId: task.runId, recorded: r.recorded })),
        ),
      ),
    ).finally(() => pool.end());

    for (const task of tasks) {
      const mine = results.filter((r) => r.runId === task.runId);
      expect(mine.filter((r) => r.recorded)).toHaveLength(1);
      expect(mine).toHaveLength(16);
    }
    const [row] = await db.sql<{ rows: number; runs: number }[]>`
      SELECT count(*)::int AS rows, count(DISTINCT run_id)::int AS runs FROM steps
      WHERE run_id = ANY(${tasks.map((t) => t.runId)}::uuid[])`;
    expect(row).toEqual({ rows: 20, runs: 20 });
  });

  it("record exactly one when they disagree, and reject the rest as mismatches", async () => {
    const queue = `q-${randomUUID()}`;
    await seedRuns(queue, 20);
    const tasks = await claimAll(queue, 20);
    const pool = victimPool(db.url, 40);
    const deps = { sql: pool, metrics: createMetrics(), leaseMs: 30_000, llmPrices: new Map() };

    const results = await Promise.all(
      tasks.flatMap((task) =>
        Array.from({ length: 16 }, (_, n) =>
          reportStep(deps, {
            taskId: task.taskId,
            workerId: "worker",
            attempt: task.attempt,
            seq: 0,
            name: `variant-${String(n)}`,
            output: n,
            durationMs: 0,
          }).then(
            () => ({ runId: task.runId, name: `variant-${String(n)}` }),
            (error: unknown) => {
              if (error instanceof StepMismatchError) return { runId: task.runId, name: undefined };
              throw error;
            },
          ),
        ),
      ),
    ).finally(() => pool.end());

    const stored = await db.sql<{ runId: string; name: string }[]>`
      SELECT run_id AS "runId", name FROM steps
      WHERE run_id = ANY(${tasks.map((t) => t.runId)}::uuid[])`;
    expect(stored).toHaveLength(20);
    for (const { runId, name } of stored) {
      const winners = results.filter((r) => r.runId === runId && r.name !== undefined);
      expect(winners).toEqual([{ runId, name }]);
    }
  });
});

interface Execution {
  readonly runId: string;
  readonly seq: number;
  readonly attempt: number;
}

/**
 * Workers run a five-step workflow the way the SDK will: replay the journal the claim
 * returned, execute only the steps after it, report each, then complete. Claims and
 * renewals are 1 ms (the worker dies before or between steps) or 2 s, and reapers recycle
 * expired leases.
 */
async function churn(queue: string, options: { readonly tolerateConnectionLoss: boolean }) {
  const pool = victimPool(db.url, 24);
  const metrics = createMetrics();
  const executions: Execution[] = [];
  const journalsSeen: string[][] = [];
  let rejected = 0;
  let lostCalls = 0;
  let finished = false;
  const deadline = Date.now() + 45_000;

  // A client retries a call whose connection dropped, as the SDK will.
  const call = <T>(work: () => Promise<T>) =>
    options.tolerateConnectionLoss ? retryOnConnectionLoss(work) : work();

  async function runTask(task: TaskAssignment, owner: string): Promise<void> {
    journalsSeen.push(task.journal.map((entry) => entry.name));
    const lease = { taskId: task.taskId, workerId: owner, attempt: task.attempt };
    // Each report renews the lease; a 1 ms renewal makes the worker die between steps,
    // leaving a partial journal for the next worker to replay.
    const deps = {
      sql: pool,
      metrics,
      leaseMs: Math.random() < 0.3 ? 1 : 2000,
      llmPrices: new Map(),
    };
    try {
      for (let seq = task.journal.length; seq < STEPS; seq++) {
        executions.push({ runId: task.runId, seq, attempt: task.attempt });
        await call(() =>
          reportStep(deps, {
            ...lease,
            seq,
            name: `step-${String(seq)}`,
            output: { attempt: task.attempt },
            durationMs: 0,
          }),
        );
      }
      await call(() => completeTask(deps, { ...lease, output: "done" }));
    } catch (error) {
      if (error instanceof LeaseLostError) rejected++;
      else throw error;
    }
  }

  const workers = Array.from({ length: 12 }, async (_, n) => {
    const owner = `worker-${String(n)}`;
    while (!finished) {
      if (Date.now() > deadline) throw new Error("runs did not all finish within 45 s");
      const leaseMs = Math.random() < 0.5 ? 1 : 2000;
      try {
        const tasks = await claimAssignments(
          pool,
          { workerId: owner, queue, workflows: ["w"], maxTasks: 2 },
          leaseMs,
        );
        if (tasks.length === 0) {
          const [row] = await pool<{ left: number }[]>`
            SELECT count(*)::int AS left FROM tasks WHERE queue = ${queue}`;
          if (row?.left === 0) finished = true;
        }
        for (const task of tasks) await runTask(task, owner);
      } catch (error) {
        if (!options.tolerateConnectionLoss || !isConnectionLoss(error)) throw error;
        lostCalls++;
      }
    }
  });
  const reapers = Array.from({ length: 3 }, async () => {
    while (!finished) {
      try {
        await releaseExpiredLeases(pool, 50);
      } catch (error) {
        if (!options.tolerateConnectionLoss || !isConnectionLoss(error)) throw error;
      }
    }
  });

  try {
    await Promise.all([...workers, ...reapers]);
  } finally {
    finished = true;
    await pool.end();
  }
  return { executions, journalsSeen, rejected, lostCalls };
}

async function expectDurableRuns(
  runIds: readonly string[],
  executions: readonly Execution[],
  journalsSeen: readonly string[][],
): Promise<void> {
  const runs = await db.sql<{ status: string }[]>`
    SELECT status FROM runs WHERE id = ANY(${[...runIds]}::uuid[])`;
  expect(runs.every((run) => run.status === "succeeded")).toBe(true);
  const steps = await db.sql<{ runId: string; seq: number; name: string; attempt: number }[]>`
    SELECT run_id AS "runId", seq, name, (output->>'attempt')::int AS attempt
    FROM steps WHERE run_id = ANY(${[...runIds]}::uuid[]) ORDER BY run_id, seq`;
  expect(steps).toHaveLength(runIds.length * STEPS);
  for (const s of steps) {
    expect(s.name).toBe(`step-${String(s.seq)}`);
    // Invariant 4: once a step is recorded, no later attempt executes it again.
    const reExecuted = executions.filter(
      (e) => e.runId === s.runId && e.seq === s.seq && e.attempt > s.attempt,
    );
    expect(reExecuted).toEqual([]);
  }
  // Every journal a worker received was a gap-free prefix of the workflow.
  for (const names of journalsSeen) {
    expect(names).toEqual(names.map((_, seq) => `step-${String(seq)}`));
  }
}

describe("multi-step runs under lease churn", () => {
  it("finish every run with each step recorded once and never re-executed after it was recorded", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await seedRuns(queue, 60);

    const { executions, journalsSeen, rejected } = await churn(queue, {
      tolerateConnectionLoss: false,
    });

    await expectDurableRuns(runIds, executions, journalsSeen);
    // Zombies and replays really happened.
    expect(rejected).toBeGreaterThan(20);
    const partial = journalsSeen.filter((names) => names.length > 0 && names.length < STEPS);
    expect(partial.length).toBeGreaterThan(10);
  });

  it("hold the same guarantees while database connections are being killed", async () => {
    const queue = `q-${randomUUID()}`;
    const runIds = await seedRuns(queue, 60);
    const killer = startBackendKiller(db.url, 5);

    let result: Awaited<ReturnType<typeof churn>>;
    try {
      result = await churn(queue, { tolerateConnectionLoss: true });
    } finally {
      expect(await killer.stop()).toBeGreaterThan(0);
    }

    await expectDurableRuns(runIds, result.executions, result.journalsSeen);
  });
});
